import ClerkKit
import Foundation
import Observation

@MainActor
@Observable
final class AuthService {
    private(set) var isSignedIn = false
    private(set) var email: String?
    private(set) var captureOwnerID: String?
    private(set) var rememberedUserID: String?
    private(set) var didExplicitlySignOut = false
    /// Set when this device's account was deleted, so what the device kept
    /// for it (queued captures) can be discarded.
    private(set) var deletedAccountID: String?

    private static let rememberedUserIDKey = "rememberedUserID"
    private static let dailyThoughtTimeKey = "dailyThoughtTime"
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var persistedRememberedUserID: String?
    @ObservationIgnored private var eventTask: Task<Void, Never>?
    @ObservationIgnored private var isSigningOut = false

    init() {
        defaults = UserDefaults(suiteName: "group.com.srinivasib.drft") ?? .standard
        let rememberedUserID = defaults.string(forKey: Self.rememberedUserIDKey)
        self.rememberedUserID = rememberedUserID
        self.persistedRememberedUserID = rememberedUserID
        captureOwnerID = rememberedUserID
    }

    func load() {
        refreshState()

        guard eventTask == nil else { return }
        eventTask = Task { [weak self] in
            for await _ in Clerk.shared.auth.events {
                guard !Task.isCancelled else { return }
                self?.refreshState()
            }
        }
    }

    func signOut() async {
        // Ignore Clerk events that arrive before its active session is replaced.
        isSigningOut = true
        if !didExplicitlySignOut { didExplicitlySignOut = true }
        if captureOwnerID != nil { captureOwnerID = nil }
        if rememberedUserID != nil { rememberedUserID = nil }
        if persistedRememberedUserID != nil {
            persistedRememberedUserID = nil
            defaults.removeObject(forKey: Self.rememberedUserIDKey)
        }
        do {
            try await Clerk.shared.auth.signOut()
        } catch {
            // A deleted user's session is already gone on the server, so
            // removing it can fail; the refreshed client carries none.
            _ = try? await Clerk.shared.refreshClient()
        }
        isSigningOut = false
        refreshState()
    }

    enum AccountDeletionError: Error {
        case notSignedIn
    }

    /// Deletes the account on the server, then forgets it on this device.
    /// Once the server has the request the deletion is final; it finishes
    /// removing the data and the Clerk user on its own.
    func deleteAccount(using convexService: ConvexService) async throws {
        guard let user = Clerk.shared.user else { throw AccountDeletionError.notSignedIn }

        // Best effort, never a gate: without a code (dismissed sheet, another
        // Apple ID on this device) the deletion goes ahead unrevoked.
        var appleAuthorizationCode: String?
        if let apple = user.externalAccounts.first(where: { $0.provider == "oauth_apple" }) {
            appleAuthorizationCode = try? await AppleReauthorization.authorizationCode(
                forAppleUserID: apple.providerUserId
            )
        }

        do {
            try await convexService.deleteAccount(appleAuthorizationCode: appleAuthorizationCode)
        } catch {
            // The reply can be lost after the server already deleted the
            // user; Clerk no longer knowing the account is the proof.
            guard (try? await Clerk.shared.refreshClient()) != nil,
                  Clerk.shared.user?.id != user.id
            else { throw error }
        }

        if deletedAccountID != user.id { deletedAccountID = user.id }
        defaults.removeObject(forKey: Self.dailyThoughtTimeKey)
        // Clerk already ended the session with the user; this clears its
        // local state and the remembered identity.
        await signOut()
    }

    private func refreshState() {
        let user = Clerk.shared.user
        // A deleted account never counts as signed in, even while Clerk's
        // local copy of its session lingers.
        let isDeletedAccount = user?.id != nil && user?.id == deletedAccountID
        let nextSignedIn = Clerk.shared.session?.status == .active && !isDeletedAccount
        if isSignedIn != nextSignedIn {
            isSignedIn = nextSignedIn
        }
        if nextSignedIn && !isSigningOut {
            if didExplicitlySignOut { didExplicitlySignOut = false }
            if let userID = user?.id {
                if captureOwnerID != userID { captureOwnerID = userID }
                if rememberedUserID != userID { rememberedUserID = userID }
                if persistedRememberedUserID != userID {
                    persistedRememberedUserID = userID
                    defaults.set(userID, forKey: Self.rememberedUserIDKey)
                }
            }
        } else if didExplicitlySignOut {
            if captureOwnerID != nil { captureOwnerID = nil }
        }
        let nextEmail = user?.primaryEmailAddress?.emailAddress ?? user?.emailAddresses.first?.emailAddress
        if email != nextEmail {
            email = nextEmail
        }
    }
}
