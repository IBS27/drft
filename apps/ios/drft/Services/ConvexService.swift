import ClerkConvex
import Combine
// ConvexMobile 0.8.1 does not yet annotate ConvexClientWithAuth as Sendable.
@preconcurrency import ConvexMobile
import Foundation
import Observation

@MainActor
@Observable
final class ConvexService {
    private(set) var authenticatedUserID: String?
    private(set) var consent: Consent = .unknown

    /// Permission to send thought text to OpenAI for connections.
    enum Consent: Equatable {
        /// Signed out, offline, or the server hasn't answered yet.
        case unknown
        /// Signed in and never asked.
        case undecided
        case decided(aiConnections: Bool)
    }

    struct Collection: Codable, Equatable, Sendable {
        let thoughts: [CollectionThought]
        let resurfacedId: String?
    }

    struct CollectionThought: Codable, Identifiable, Equatable, Sendable {
        let _id: String
        let preview: String
        let createdAt: Double
        /// Set while the thought is held on the web; the phone only shows it.
        var heldAt: Double? = nil

        var id: String { _id }
    }

    struct Thought: Decodable, Equatable, Sendable {
        enum Status: String, Decodable, Sendable {
            case open
            case resting
        }

        let _id: String
        let text: String
        let createdAt: Double
        let status: Status
        let restingNote: String?
        let restedAt: Double?
        let lastReturnedAt: Double?
        var heldAt: Double? = nil
        let connections: [Connection]
    }

    struct Connection: Decodable, Equatable, Sendable {
        enum ThoughtStatus: String, Decodable, Sendable {
            case open
            case resting
        }

        let _id: String
        let otherId: String
        let otherText: String
        let otherCreatedAt: Double
        let otherStatus: ThoughtStatus
    }

    private struct ConsentRecord: Decodable {
        let aiConnections: Bool
    }

    private struct DailyThoughtSettings: Decodable {
        let sendTime: String
    }

    private struct TokenClaims: Decodable {
        let sub: String
    }

    @ObservationIgnored private let authProvider: ClerkConvexAuthProvider
    @ObservationIgnored private let client: ConvexClientWithAuth<String>
    @ObservationIgnored private let collectionCache: CollectionCache
    @ObservationIgnored private var authStateCancellable: AnyCancellable?
    @ObservationIgnored private var consentSubscription: AnyCancellable?
    @ObservationIgnored private var consentUserID: String?
    @ObservationIgnored private var thoughtCache: [String: Thought] = [:]
    @ObservationIgnored private var thoughtRecency: [String] = []
    @ObservationIgnored private var prewarmSubscriptions: [String: AnyCancellable] = [:]
    @ObservationIgnored private var prewarmTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var isLocalCachingSuspended = false

    private static let jwtDecoder = JSONDecoder()
    private static let thoughtCacheLimit = 24
    private static let prewarmDuration: Duration = .seconds(6)
    private static let prewarmLimit = 6

    // Debug builds (Xcode runs) use the dev deployment; Release builds on device use prod.
    #if DEBUG
    static let deploymentUrl = "https://hidden-penguin-861.convex.cloud"
    #else
    static let deploymentUrl = "https://optimistic-stork-701.convex.cloud"
    #endif

    init() {
        let authProvider = ClerkConvexAuthProvider()
        let client = ConvexClientWithAuth(
            deploymentUrl: Self.deploymentUrl,
            authProvider: authProvider
        )
        self.authProvider = authProvider
        self.client = client
        collectionCache = CollectionCache(deploymentURL: Self.deploymentUrl)

        authStateCancellable = client.authState
            .receive(on: DispatchQueue.main)
            .sink { [weak self] state in
                guard let self else { return }
                switch state {
                case .authenticated(let token):
                    let userID = Self.userID(from: token)
                    if self.authenticatedUserID == nil, userID != nil {
                        self.isLocalCachingSuspended = false
                    }
                    // Guard equality so periodic ~50s Clerk token refreshes do
                    // not invalidate every view observing authenticatedUserID.
                    if self.authenticatedUserID != userID {
                        self.authenticatedUserID = userID
                    }
                    self.observeConsent(userID: userID)
                case .loading, .unauthenticated:
                    if self.authenticatedUserID != nil {
                        self.authenticatedUserID = nil
                    }
                    self.observeConsent(userID: nil)
                }
            }
    }

    func capture(_ capture: PendingCapture) async throws -> String {
        try await client.mutation("thoughts:capture", with: Self.arguments(for: capture))
    }

    private struct CaptureResult: Decodable {
        let thoughtId: String?
    }

    /// Several captures in one round trip. Nil when the server's session isn't
    /// `ownerID`'s; it stored nothing.
    func captureMany(
        _ captures: [PendingCapture],
        ownerID: String
    ) async throws -> [CaptureOutcome]? {
        let results: [CaptureResult]? = try await client.mutation(
            "thoughts:captureMany",
            with: Self.arguments(for: captures, ownerID: ownerID)
        )
        return results?.map { $0.thoughtId == nil ? .refused : .kept }
    }

    // Nonisolated, so what they build can be handed to the client off the
    // main actor.
    private nonisolated static func arguments(
        for captures: [PendingCapture],
        ownerID: String
    ) -> [String: ConvexEncodable?] {
        let encoded: [ConvexEncodable?] = captures.map { arguments(for: $0) }
        return ["userId": ownerID, "captures": encoded]
    }

    private nonisolated static func arguments(
        for capture: PendingCapture
    ) -> [String: ConvexEncodable?] {
        [
            "text": capture.text,
            "clientId": capture.clientID,
            "createdAt": (capture.createdAt.timeIntervalSince1970 * 1000).rounded(),
        ]
    }

    func collection(date: String) -> AnyPublisher<Collection, ClientError> {
        client.subscribe(
            to: "thoughts:collection",
            with: ["date": date],
            yielding: Collection.self
        )
    }

    // The phone never shows notes: leaving them out keeps the notes row out of
    // the query, so a notes autosave on the web doesn't re-run it here.
    private static func thoughtViewArgs(id: String) -> [String: ConvexEncodable?] {
        ["thoughtId": id, "includeNotes": false]
    }

    func thought(id: String) -> AnyPublisher<Thought?, ClientError> {
        stopPrewarmingThought(id: id)
        return client.subscribe(
            to: "thoughts:view",
            with: Self.thoughtViewArgs(id: id),
            yielding: Thought?.self
        )
    }

    func cachedCollection(userID: String, date: String) async -> Collection? {
        await collectionCache.load(userID: userID, date: date)
    }

    func cacheCollection(_ collection: Collection, userID: String, date: String) async {
        guard !isLocalCachingSuspended else { return }
        await collectionCache.store(collection, userID: userID, date: date)
    }

    func cachedThought(id: String) -> Thought? {
        guard let thought = thoughtCache[id] else { return nil }
        touchThought(id: id)
        return thought
    }

    func cacheThought(_ thought: Thought) {
        guard !isLocalCachingSuspended else { return }
        thoughtCache[thought._id] = thought
        touchThought(id: thought._id)

        while thoughtRecency.count > Self.thoughtCacheLimit {
            let evictedID = thoughtRecency.removeFirst()
            thoughtCache.removeValue(forKey: evictedID)
        }
    }

    /// Prefetches a thought on touch-down and tears down the temporary
    /// subscription as soon as the first snapshot lands (or after 6s).
    func prewarmThought(id: String) {
        guard !isLocalCachingSuspended, authenticatedUserID != nil else { return }
        guard thoughtCache[id] == nil, prewarmSubscriptions[id] == nil else { return }
        guard prewarmSubscriptions.count < Self.prewarmLimit else { return }

        prewarmSubscriptions[id] = client.subscribe(
            to: "thoughts:view",
            with: Self.thoughtViewArgs(id: id),
            yielding: Thought?.self
        )
        .first()
        .receive(on: DispatchQueue.main)
        .sink(
            receiveCompletion: { [weak self] _ in
                self?.stopPrewarmingThought(id: id)
            },
            receiveValue: { [weak self] thought in
                if let thought {
                    self?.cacheThought(thought)
                }
                self?.stopPrewarmingThought(id: id)
            }
        )
        prewarmTasks[id] = Task { @MainActor [weak self] in
            try? await Task.sleep(for: Self.prewarmDuration)
            guard !Task.isCancelled else { return }
            self?.stopPrewarmingThought(id: id)
        }
    }

    func resumeLocalCaching() {
        isLocalCachingSuspended = false
    }

    func clearLocalCaches() {
        isLocalCachingSuspended = true
        thoughtCache.removeAll()
        thoughtRecency.removeAll()
        for subscription in prewarmSubscriptions.values {
            subscription.cancel()
        }
        prewarmSubscriptions.removeAll()
        for task in prewarmTasks.values {
            task.cancel()
        }
        prewarmTasks.removeAll()
        Task { [collectionCache] in
            await collectionCache.clear()
        }
    }

    func rest(thoughtID: String, closingLine: String?) async throws {
        if let closingLine {
            try await client.mutation(
                "thoughts:rest",
                with: [
                    "thoughtId": thoughtID,
                    "note": closingLine,
                ]
            )
        } else {
            try await client.mutation(
                "thoughts:rest",
                with: ["thoughtId": thoughtID]
            )
        }
    }

    func dismissConnection(id: String) async throws {
        try await client.mutation(
            "thoughts:dismissConnection",
            with: ["connectionId": id]
        )
    }

    func undismissConnection(id: String) async throws {
        try await client.mutation(
            "thoughts:undismissConnection",
            with: ["connectionId": id]
        )
    }

    func dailyThoughtSendTime() async throws -> String? {
        let settings = client.subscribe(
            to: "settings:get",
            yielding: DailyThoughtSettings?.self
        )
        for try await value in settings.first().values {
            return value?.sendTime
        }
        return nil
    }

    func setAiConnections(_ allowed: Bool) async throws {
        let userID = consentUserID
        try await client.mutation(
            "consent:setAiConnections",
            with: ["allowed": allowed]
        )
        if let userID, userID == consentUserID {
            let next: Consent = .decided(aiConnections: allowed)
            if consent != next { consent = next }
        }
    }

    func ensureSettings(timezone: String, email: String?) async throws {
        var args: [String: ConvexEncodable?] = ["timezone": timezone]
        if let email {
            args["email"] = email
        }
        try await client.mutation("settings:ensure", with: args)
    }

    func saveDailyThoughtSettings(
        sendTime: String,
        timezone: String,
        email: String?
    ) async throws {
        if let email {
            try await client.mutation(
                "settings:save",
                with: [
                    "sendTime": sendTime,
                    "timezone": timezone,
                    "email": email,
                ]
            )
        } else {
            try await client.mutation(
                "settings:save",
                with: [
                    "sendTime": sendTime,
                    "timezone": timezone,
                ]
            )
        }
    }

    func deleteAccount(appleAuthorizationCode: String?) async throws {
        if let appleAuthorizationCode {
            try await client.action(
                "account:deleteAccount",
                with: ["appleAuthorizationCode": appleAuthorizationCode]
            )
        } else {
            try await client.action("account:deleteAccount", with: [:])
        }
    }

    private func observeConsent(userID: String?) {
        guard userID != consentUserID else { return }
        consentUserID = userID
        if consent != .unknown { consent = .unknown }
        consentSubscription?.cancel()
        consentSubscription = nil
        guard userID != nil else { return }

        consentSubscription = client.subscribe(
            to: "consent:get",
            yielding: ConsentRecord?.self
        )
        .receive(on: DispatchQueue.main)
        .sink(
            receiveCompletion: { _ in },
            receiveValue: { [weak self] record in
                guard let self else { return }
                let next: Consent = record.map {
                    .decided(aiConnections: $0.aiConnections)
                } ?? .undecided
                if self.consent != next {
                    self.consent = next
                }
            }
        )
    }

    private static func userID(from token: String) -> String? {
        let segments = token.split(separator: ".")
        guard segments.count > 1 else { return nil }

        var payload = String(segments[1])
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let padding = (4 - payload.count % 4) % 4
        payload.append(String(repeating: "=", count: padding))

        guard let data = Data(base64Encoded: payload) else { return nil }
        return try? jwtDecoder.decode(TokenClaims.self, from: data).sub
    }

    private func touchThought(id: String) {
        thoughtRecency.removeAll { $0 == id }
        thoughtRecency.append(id)
    }

    private func stopPrewarmingThought(id: String) {
        prewarmSubscriptions.removeValue(forKey: id)?.cancel()
        prewarmTasks.removeValue(forKey: id)?.cancel()
    }
}
