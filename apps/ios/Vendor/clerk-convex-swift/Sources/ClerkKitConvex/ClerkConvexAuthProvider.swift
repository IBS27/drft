import ClerkKit
@preconcurrency import ConvexMobile

@MainActor
public final class ClerkConvexAuthProvider: AuthProvider {
    public typealias T = String

    private var onIdToken: (@Sendable (String?) -> Void)?
    private var authEventTask: Task<Void, Never>?
    private weak var client: ConvexClientWithAuth<String>?

    public init() {}

    public func bind(client: ConvexClientWithAuth<String>) {
        self.client = client
        startAuthEventSync()
    }

    public func login(
        onIdToken: @Sendable @escaping (String?) -> Void
    ) async throws -> String {
        try await authenticate(onIdToken: onIdToken)
    }

    public func loginFromCache(
        onIdToken: @Sendable @escaping (String?) -> Void
    ) async throws -> String {
        try await authenticate(onIdToken: onIdToken)
    }

    // Clerk sign-out is owned by the app. Calling it here would fire a second
    // sign-out request whenever the bridge reacts to a session change, and
    // would escalate a mere session expiry into a full Clerk sign-out. It can
    // also throw, which would abort ConvexClientWithAuth.logout() before it
    // clears its auth bridge.
    public func logout() async throws {
        onIdToken = nil
    }

    public nonisolated func extractIdToken(from authResult: String) -> String {
        authResult
    }

    private func authenticate(
        onIdToken: @Sendable @escaping (String?) -> Void
    ) async throws -> String {
        self.onIdToken = onIdToken
        return try await fetchToken()
    }

    private func fetchToken() async throws -> String {
        guard Clerk.shared.isLoaded else {
            throw ClerkConvexAuthError.clerkNotLoaded
        }
        guard let session = Clerk.shared.session, session.status == .active else {
            throw ClerkConvexAuthError.noActiveSession
        }
        guard let token = try await session.getToken() else {
            throw ClerkConvexAuthError.tokenRetrievalFailed("Token returned nil")
        }
        return token
    }

    // Single unified event loop handles both session changes and token
    // refreshes (eliminating duplicate AsyncStream subscriptions), and only
    // triggers initial loginFromCache once Clerk is loaded.
    private func startAuthEventSync() {
        authEventTask?.cancel()
        authEventTask = Task { @MainActor [weak self] in
            guard let self else { return }

            if Clerk.shared.isLoaded {
                await syncSession(newSession: Clerk.shared.session)
            }
            for await event in Clerk.shared.auth.events {
                guard !Task.isCancelled else { break }
                switch event {
                case .sessionChanged(let oldSession, let newSession):
                    await syncSession(oldSession: oldSession, newSession: newSession)
                case .tokenRefreshed:
                    guard let onIdToken else { continue }
                    do {
                        onIdToken(try await fetchToken())
                    } catch ClerkConvexAuthError.noActiveSession {
                        onIdToken(nil)
                    } catch {
                        // Transient failure (offline, Clerk hiccup): keep the
                        // current token so the Convex auth bridge stays alive.
                    }
                default:
                    continue
                }
            }
        }
    }

    private func syncSession(oldSession: Session? = nil, newSession: Session?) async {
        guard let client else { return }

        if shouldLogin(oldSession: oldSession, newSession: newSession) {
            _ = await client.loginFromCache()
        } else if shouldLogout(oldSession: oldSession, newSession: newSession) {
            await client.logout()
        }
    }

    private func shouldLogin(oldSession: Session?, newSession: Session?) -> Bool {
        newSession?.status == .active &&
            (oldSession?.status != .active || oldSession?.id != newSession?.id)
    }

    // A session can expire or be revoked while Clerk still holds the object,
    // so anything but `.active` counts as signed out — not just nil.
    private func shouldLogout(oldSession: Session?, newSession: Session?) -> Bool {
        oldSession != nil && newSession?.status != .active
    }
}
