import Foundation
import Network
import UIKit

/// A kept thought on its way to the server. `clientID` is the queue item's
/// id, written to disk with it, so every retry of one capture, across
/// launches too, names the same thought and the server stores it once.
struct PendingCapture: Sendable {
    let clientID: String
    let text: String
    let createdAt: Date
}

/// The server's answer for one thought of a batch.
enum CaptureOutcome: Sendable {
    case kept
    /// The server can never store it, however often it is sent.
    case refused
}

private struct CaptureQueueItem: Codable, Sendable {
    let id: UUID
    let text: String
    let createdAt: Date
    let ownerID: String?
    let sequence: UInt64

    private enum CodingKeys: String, CodingKey {
        case id
        case text
        case createdAt
        case ownerID
        case sequence
    }

    init(
        id: UUID,
        text: String,
        createdAt: Date,
        ownerID: String?,
        sequence: UInt64
    ) {
        self.id = id
        self.text = text
        self.createdAt = createdAt
        self.ownerID = ownerID
        self.sequence = sequence
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(UUID.self, forKey: .id)
        text = try container.decode(String.self, forKey: .text)
        createdAt = try container.decode(Date.self, forKey: .createdAt)
        ownerID = try container.decodeIfPresent(String.self, forKey: .ownerID)
        sequence = try container.decodeIfPresent(UInt64.self, forKey: .sequence) ?? 0
    }

    var pendingCapture: PendingCapture {
        PendingCapture(clientID: id.uuidString, text: text, createdAt: createdAt)
    }

    func owned(by ownerID: String) -> CaptureQueueItem {
        CaptureQueueItem(
            id: id,
            text: text,
            createdAt: createdAt,
            ownerID: ownerID,
            sequence: sequence
        )
    }
}

/// Dedicated Swift actor isolating all capture queue disk I/O off the main
/// thread (zero main-thread fsync stalls and zero unfair-lock priority
/// inversion). Enqueue runs at `.userInitiated` priority and completes in <2ms,
/// well inside the 250ms Keep confirmation fade.
private actor CaptureQueueStore {
    private struct Record: Codable {
        enum Operation: String, Codable {
            case put
            case remove
        }

        let operation: Operation
        let item: CaptureQueueItem?
        let id: UUID?

        static func put(_ item: CaptureQueueItem) -> Record {
            Record(operation: .put, item: item, id: nil)
        }

        static func remove(_ id: UUID) -> Record {
            Record(operation: .remove, item: nil, id: id)
        }
    }

    private static let appGroup = "group.com.srinivasib.drft"
    private static let directoryName = "CaptureQueue"
    private static let logName = "CaptureQueue.log"
    private static let legacySnapshotName = "CaptureQueue.items.json"
    private static let legacyJournalName = "CaptureQueue.journal"

    private let deploymentUrl: String
    private let fileManager = FileManager()
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    private var directoryURL: URL?
    private var logURL: URL?
    private var legacySnapshotURL: URL?
    private var legacyJournalURL: URL?
    private var directoryPrepared = false
    private var didLoad = false
    private var items: [CaptureQueueItem] = []
    /// Thoughts the server refused for good. They stay in the log, word for
    /// word, but step aside so what was captured after them can go. Not
    /// written down: each launch offers them again, in case the server has
    /// since learned to take them.
    private var refusedIDs: Set<UUID> = []
    private var lastSequence: UInt64 = 0
    private var recordCount = 0

    init(deploymentUrl: String) {
        self.deploymentUrl = deploymentUrl
    }

    func preload() -> Bool {
        hasItems()
    }

    func hasItems() -> Bool {
        loadIfNeeded()
        return items.contains { !refusedIDs.contains($0.id) }
    }

    func enqueue(id: UUID, text: String, createdAt: Date, ownerID: String?) {
        loadIfNeeded()
        lastSequence += 1
        let item = CaptureQueueItem(
            id: id,
            text: text,
            createdAt: createdAt,
            ownerID: ownerID,
            sequence: lastSequence
        )
        _ = append([.put(item)])
        items.append(item)
        // Compaction runs during acknowledge/discard, never on the Keep hot path.
    }

    func adoptOrphanedItems(ownerID: String) -> Bool {
        loadIfNeeded()
        let orphanedIDs = Set(items.lazy.filter { $0.ownerID == nil }.map(\.id))
        guard !orphanedIDs.isEmpty else { return true }

        let adopted = items.map { item in
            item.ownerID == nil ? item.owned(by: ownerID) : item
        }
        let records = adopted.filter { orphanedIDs.contains($0.id) }.map(Record.put)
        guard append(records) else { return false }
        items = adopted
        compactIfNeeded()
        return true
    }

    // Account deletion. Ownerless items could only have been that person's.
    // Memory changes only once the log on disk agrees.
    func discard(ownerID: String) -> Bool {
        loadIfNeeded()
        let discarded = items.filter { $0.ownerID == nil || $0.ownerID == ownerID }
        guard !discarded.isEmpty else { return true }
        guard append(discarded.map { .remove($0.id) }) else { return false }
        let ids = Set(discarded.map(\.id))
        items.removeAll { ids.contains($0.id) }
        compactIfNeeded()
        return true
    }

    /// The next thoughts to send, oldest first: up to `count` of them and
    /// `bytes` of text, but always at least one if any are waiting.
    func oldestItems(ownerID: String, count: Int, bytes: Int) -> [CaptureQueueItem] {
        loadIfNeeded()
        var batch: [CaptureQueueItem] = []
        var batchBytes = 0
        for item in items where item.ownerID == ownerID && !refusedIDs.contains(item.id) {
            batchBytes += item.text.utf8.count
            guard batch.isEmpty || batchBytes <= bytes else { break }
            batch.append(item)
            if batch.count == count { break }
        }
        return batch
    }

    /// Lets go of what the server kept, in one write, and sets aside what it
    /// refused.
    func settle(kept: Set<UUID>, refused: Set<UUID>) -> Bool {
        loadIfNeeded()
        refusedIDs.formUnion(refused)
        let sent = items.filter { kept.contains($0.id) }
        guard append(sent.map { .remove($0.id) }) else { return false }
        items.removeAll { kept.contains($0.id) }
        compactIfNeeded()
        return true
    }

    private func resolvePathsIfNeeded() -> (dir: URL, log: URL, snap: URL, journal: URL) {
        if let dir = directoryURL, let log = logURL, let snap = legacySnapshotURL, let journal = legacyJournalURL {
            return (dir, log, snap, journal)
        }
        let deploymentID = URL(string: deploymentUrl)?.host ?? "default"
        let baseURL: URL
        if let groupURL = fileManager.containerURL(
            forSecurityApplicationGroupIdentifier: Self.appGroup
        ) {
            baseURL = groupURL
        } else if let applicationSupport = fileManager.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        ).first {
            baseURL = applicationSupport.appendingPathComponent("drft", isDirectory: true)
        } else {
            baseURL = fileManager.temporaryDirectory
                .appendingPathComponent("drft", isDirectory: true)
        }
        let dir = baseURL
            .appendingPathComponent(Self.directoryName, isDirectory: true)
            .appendingPathComponent(deploymentID, isDirectory: true)
        let log = dir.appendingPathComponent(Self.logName)
        let snap = dir.appendingPathComponent(Self.legacySnapshotName)
        let journal = dir.appendingPathComponent(Self.legacyJournalName)
        directoryURL = dir
        logURL = log
        legacySnapshotURL = snap
        legacyJournalURL = journal
        return (dir, log, snap, journal)
    }

    private func loadIfNeeded() {
        guard !didLoad else { return }
        didLoad = true
        let paths = resolvePathsIfNeeded()
        prepareDirectory(paths.dir)

        var entriesByID: [UUID: CaptureQueueItem] = [:]
        var removedIDs: Set<UUID> = []
        replayLog(at: paths.log, into: &entriesByID, removedIDs: &removedIDs)

        let legacyFiles = legacyFileItems(in: paths.dir, excluding: paths.snap)
        let legacyItems =
            (decodeItems(at: paths.snap) ?? [])
            + legacyFiles.map(\.0)
            + legacyJournalItems(at: paths.journal)
        for item in legacyItems where !removedIDs.contains(item.id) {
            merge(item, into: &entriesByID)
        }

        items = entriesByID.values.sorted(by: Self.precedes)
        lastSequence = items.map(\.sequence).max() ?? 0

        guard
            !legacyFiles.isEmpty
                || fileManager.fileExists(atPath: paths.snap.path)
                || fileManager.fileExists(atPath: paths.journal.path)
        else { return }
        guard rewriteLog() else { return }

        for (_, url) in legacyFiles {
            try? fileManager.removeItem(at: url)
        }
        try? fileManager.removeItem(at: paths.snap)
        try? fileManager.removeItem(at: paths.journal)
    }

    private func merge(
        _ item: CaptureQueueItem,
        into entriesByID: inout [UUID: CaptureQueueItem]
    ) {
        if let existing = entriesByID[item.id] {
            if existing.ownerID == nil, item.ownerID != nil {
                entriesByID[item.id] = item
            }
        } else {
            entriesByID[item.id] = item
        }
    }

    private func append(_ records: [Record]) -> Bool {
        guard !records.isEmpty else { return true }
        let paths = resolvePathsIfNeeded()
        prepareDirectory(paths.dir)

        do {
            // Starts on a fresh line, in case the last write was cut short:
            // joined to its remains, the first record would be unreadable.
            let data = try Data([0x0A]) + encoded(records)
            if fileManager.fileExists(atPath: paths.log.path) {
                let handle = try FileHandle(forWritingTo: paths.log)
                defer { try? handle.close() }
                try handle.seekToEnd()
                try handle.write(contentsOf: data)
                try handle.synchronize()
            } else {
                try data.write(
                    to: paths.log,
                    options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
                )
            }
            recordCount += records.count
            return true
        } catch {
            directoryPrepared = false
            return false
        }
    }

    private func rewriteLog() -> Bool {
        let paths = resolvePathsIfNeeded()
        prepareDirectory(paths.dir)
        do {
            if items.isEmpty {
                if fileManager.fileExists(atPath: paths.log.path) {
                    try fileManager.removeItem(at: paths.log)
                }
                recordCount = 0
                return true
            }

            let data = try encoded(items.map(Record.put))
            try data.write(
                to: paths.log,
                options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
            )
            recordCount = items.count
            return true
        } catch {
            directoryPrepared = false
            return false
        }
    }

    private func compactIfNeeded() {
        guard recordCount > max(128, items.count * 3) else { return }
        _ = rewriteLog()
    }

    private func encoded(_ records: [Record]) throws -> Data {
        var data = Data()
        for record in records {
            data.append(try encoder.encode(record))
            data.append(0x0A)
        }
        return data
    }

    private func prepareDirectory(_ dir: URL) {
        guard !directoryPrepared else { return }
        try? fileManager.createDirectory(
            at: dir,
            withIntermediateDirectories: true
        )
        directoryPrepared = true
    }

    private func decodeItems(at url: URL) -> [CaptureQueueItem]? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? decoder.decode([CaptureQueueItem].self, from: data)
    }

    private func replayLog(
        at url: URL,
        into entriesByID: inout [UUID: CaptureQueueItem],
        removedIDs: inout Set<UUID>
    ) {
        guard let data = try? Data(contentsOf: url) else { return }
        for recordData in data.split(separator: 0x0A) {
            guard !recordData.isEmpty,
                  let record = try? decoder.decode(Record.self, from: Data(recordData))
            else { continue }
            recordCount += 1
            switch record.operation {
            case .put:
                if let item = record.item {
                    entriesByID[item.id] = item
                    removedIDs.remove(item.id)
                }
            case .remove:
                if let id = record.id {
                    entriesByID.removeValue(forKey: id)
                    removedIDs.insert(id)
                }
            }
        }
    }

    private func legacyFileItems(in dir: URL, excluding snap: URL) -> [(CaptureQueueItem, URL)] {
        guard
            let fileURLs = try? fileManager.contentsOfDirectory(
                at: dir,
                includingPropertiesForKeys: nil,
                options: [.skipsHiddenFiles]
            )
        else { return [] }

        return fileURLs.compactMap { fileURL in
            guard fileURL.pathExtension == "json",
                fileURL != snap,
                let data = try? Data(contentsOf: fileURL),
                let item = try? decoder.decode(CaptureQueueItem.self, from: data)
            else { return nil }
            return (item, fileURL)
        }
    }

    private func legacyJournalItems(at url: URL) -> [CaptureQueueItem] {
        guard let data = try? Data(contentsOf: url) else { return [] }
        return data.split(separator: 0x0A).compactMap { recordData in
            try? decoder.decode(CaptureQueueItem.self, from: Data(recordData))
        }
    }

    private static func precedes(
        _ left: CaptureQueueItem,
        _ right: CaptureQueueItem
    ) -> Bool {
        if left.sequence == right.sequence {
            return left.id.uuidString < right.id.uuidString
        }
        return left.sequence < right.sequence
    }
}

@MainActor
final class CaptureQueue {
    typealias Sender = @MainActor @Sendable (PendingCapture) async throws -> String
    /// Answers for each capture in order, or nil if the server's session
    /// belongs to someone other than the owner and nothing was stored.
    typealias BatchSender =
        @MainActor @Sendable ([PendingCapture], _ ownerID: String) async throws -> [CaptureOutcome]?

    /// The server takes no more than this many at once (`CAPTURES_LIMIT`).
    private static let batchCount = 50
    /// Small enough to get through on a poor connection before it drops.
    private static let batchBytes = 256 * 1024

    private let store: CaptureQueueStore
    private let send: Sender
    private let sendBatch: BatchSender
    private let pathMonitor = NWPathMonitor()
    private let pathMonitorQueue = DispatchQueue(
        label: "com.srinivasib.drft.capture-queue.network"
    )

    private var authenticatedUserID: String?
    /// Fast-path flag: true until preloaded empty, false when known empty so
    /// resume/network events skip background-task and actor hops completely.
    private var mayHavePendingItems: Bool = true
    /// Number of in-flight off-main `enqueue` writes; serializes rapid taps in
    /// exact tap order and prevents `preload()` from clearing `mayHavePendingItems`.
    private var pendingEnqueueCount = 0
    private var enqueueTailTask: Task<Void, Never>?
    private var persistBackgroundTasks: [UUID: UIBackgroundTaskIdentifier] = [:]
    private var isFlushing = false
    private var flushAgain = false
    /// How many of the next thoughts to send one by one, because the server
    /// turned down the batch they were in.
    private var sendAlone = 0
    private var retryDelay: Int64 = 1
    private var retryTask: Task<Void, Never>?
    private var activeTask: Task<Void, Never>?
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid

    init(
        deploymentUrl: String,
        send: @escaping Sender,
        sendBatch: @escaping BatchSender
    ) {
        store = CaptureQueueStore(deploymentUrl: deploymentUrl)
        self.send = send
        self.sendBatch = sendBatch

        // Preload off the main thread so cold launch never blocks on
        // containermanagerd App Group IPC or disk reads.
        Task(priority: .utility) { [weak self, store] in
            let nonEmpty = await store.preload()
            await MainActor.run {
                guard let self else { return }
                // Any thought kept since launch came after this answer.
                if !nonEmpty && self.enqueueTailTask == nil {
                    self.mayHavePendingItems = false
                } else if nonEmpty {
                    self.mayHavePendingItems = true
                    Task { [weak self] in await self?.flush() }
                }
            }
        }

        startNetworkMonitoring()
        startActiveMonitoring()
    }

    @discardableResult
    func enqueue(text: String, ownerID: String?) -> Task<Void, Never> {
        let id = UUID()
        let createdAt = Date.now
        mayHavePendingItems = true
        pendingEnqueueCount += 1

        // Persist off-main at userInitiated priority, chained onto `enqueueTailTask`
        // so rapid back-to-back captures always persist in strict tap order.
        // Callers await the returned task before confirming "Kept" so a thought is
        // durably on disk before the user ever sees confirmation.
        let bgID = UIApplication.shared.beginBackgroundTask(withName: "Capture persist") { [weak self] in
            self?.endPersistBackgroundTask(id: id)
        }
        if bgID != .invalid {
            persistBackgroundTasks[id] = bgID
        }
        let previousTask = enqueueTailTask
        let persistTask = Task(priority: .userInitiated) { [store] in
            await previousTask?.value
            await store.enqueue(id: id, text: text, createdAt: createdAt, ownerID: ownerID)
        }
        enqueueTailTask = persistTask
        Task(priority: .userInitiated) { [weak self] in
            await persistTask.value
            await MainActor.run {
                guard let self else { return }
                self.endPersistBackgroundTask(id: id)
                self.pendingEnqueueCount = max(0, self.pendingEnqueueCount - 1)
                self.mayHavePendingItems = true
                Task { [weak self] in
                    await self?.flush()
                }
            }
        }
        return persistTask
    }

    private func endPersistBackgroundTask(id: UUID) {
        guard let bgID = persistBackgroundTasks.removeValue(forKey: id),
              bgID != .invalid
        else { return }
        UIApplication.shared.endBackgroundTask(bgID)
    }

    /// Drops every unsent capture of a deleted account.
    func discardItems(ownerID: String) async {
        for attempt in 0..<5 {
            if await store.discard(ownerID: ownerID) {
                mayHavePendingItems = await store.hasItems()
                return
            }
            try? await Task.sleep(for: .seconds(1 << attempt))
        }
    }

    func updateAuthenticatedUserID(_ userID: String?) {
        guard authenticatedUserID != userID else { return }
        authenticatedUserID = userID
        retryTask?.cancel()
        retryTask = nil
        retryDelay = 1

        guard userID != nil, mayHavePendingItems else { return }
        Task { [weak self] in
            await self?.flush()
        }
    }

    func flush() async {
        guard authenticatedUserID != nil, mayHavePendingItems else { return }
        guard !isFlushing else {
            flushAgain = true
            return
        }

        isFlushing = true
        retryTask?.cancel()
        retryTask = nil

        beginBackgroundTask()
        await sendQueuedItems()
        endBackgroundTask()
        isFlushing = false
    }

    private func sendQueuedItems() async {
        var storeHasItems = true
        repeat {
            flushAgain = false
            sendAlone = 0

            guard let ownerID = authenticatedUserID else { break }
            if !(await store.adoptOrphanedItems(ownerID: ownerID)) {
                scheduleRetry()
                return
            }
            while authenticatedUserID == ownerID {
                let batch = await store.oldestItems(
                    ownerID: ownerID,
                    count: sendAlone > 0 ? 1 : Self.batchCount,
                    bytes: Self.batchBytes
                )
                guard !batch.isEmpty, authenticatedUserID == ownerID else { break }

                let settled = await sendItems(batch, ownerID: ownerID)
                // Sent, but perhaps not as its owner. It is offered again when
                // they are back, and the server knows it if it was kept.
                guard authenticatedUserID == ownerID else { break }
                guard settled else {
                    scheduleRetry()
                    return
                }
                retryDelay = 1
            }
            if authenticatedUserID != nil, authenticatedUserID != ownerID {
                flushAgain = true
            }
            // Inside the loop: a thought saved while this is being answered
            // asks for another round, and nobody would hear it afterwards.
            storeHasItems = await store.hasItems()
        } while flushAgain

        mayHavePendingItems = pendingEnqueueCount > 0 || storeHasItems
        retryDelay = 1
    }

    /// Sends the thoughts and settles them on disk. False means try again
    /// later; they are all still queued.
    ///
    /// Even one thought goes as a batch, because a batch names its owner. The
    /// client holds a mutation while it is offline and sends it as whoever is
    /// signed in when it's back; only the server can tell that it's not them.
    private func sendItems(_ batch: [CaptureQueueItem], ownerID: String) async -> Bool {
        if sendAlone > 0 {
            sendAlone -= 1
            guard (try? await send(batch[0].pendingCapture)) != nil,
                authenticatedUserID == ownerID
            else { return false }
            return await store.settle(kept: [batch[0].id], refused: [])
        }

        do {
            guard let outcomes = try await sendBatch(batch.map(\.pendingCapture), ownerID),
                outcomes.count == batch.count,
                authenticatedUserID == ownerID
            else { return false }
            var kept: Set<UUID> = []
            var refused: Set<UUID> = []
            for (item, outcome) in zip(batch, outcomes) {
                switch outcome {
                case .kept: kept.insert(item.id)
                case .refused: refused.insert(item.id)
                }
            }
            return await store.settle(kept: kept, refused: refused)
        } catch {
            // A server without batches, or one that wouldn't take this one.
            // Go through the same thoughts one at a time, as ever.
            guard authenticatedUserID == ownerID else { return false }
            sendAlone = batch.count
            return await sendItems(Array(batch.prefix(1)), ownerID: ownerID)
        }
    }

    private func beginBackgroundTask() {
        backgroundTask = UIApplication.shared.beginBackgroundTask(
            withName: "Capture upload"
        ) { [weak self] in
            self?.endBackgroundTask()
        }
    }

    private func endBackgroundTask() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    private func scheduleRetry() {
        guard authenticatedUserID != nil, retryTask == nil else { return }
        let delay = retryDelay
        retryDelay = min(retryDelay * 2, 60)

        retryTask = Task { [weak self] in
            do {
                try await Task.sleep(for: .seconds(delay))
            } catch {
                return
            }
            guard let self else { return }
            retryTask = nil
            await flush()
        }
    }

    private func startNetworkMonitoring() {
        pathMonitor.pathUpdateHandler = { [weak self] path in
            guard path.status == .satisfied else { return }
            Task { @MainActor [weak self] in
                await self?.flush()
            }
        }
        pathMonitor.start(queue: pathMonitorQueue)
    }

    private func startActiveMonitoring() {
        activeTask = Task { [weak self] in
            for await _ in NotificationCenter.default.notifications(
                named: UIApplication.didBecomeActiveNotification
            ) {
                guard !Task.isCancelled else { return }
                await self?.flush()
            }
        }
    }
}
