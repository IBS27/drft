import Foundation

actor CollectionCache {
    private struct Entry: Codable, Equatable {
        let userID: String
        let date: String
        let collection: ConvexService.Collection
    }

    private let fileManager: FileManager
    private let directoryURL: URL
    private let fileURL: URL
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()
    private var directoryPrepared = false
    private var lastStored: Entry?

    init(
        deploymentURL: String,
        fileManager: FileManager = .default
    ) {
        self.fileManager = fileManager

        let applicationSupport =
            fileManager.urls(
                for: .applicationSupportDirectory,
                in: .userDomainMask
            ).first ?? fileManager.temporaryDirectory
        let deploymentID = URL(string: deploymentURL)?.host ?? "default"
        let directoryURL =
            applicationSupport
            .appendingPathComponent("drft", isDirectory: true)
            .appendingPathComponent("CollectionCache", isDirectory: true)
            .appendingPathComponent(deploymentID, isDirectory: true)

        self.directoryURL = directoryURL
        fileURL = directoryURL.appendingPathComponent("collection.json")
    }

    /// The thoughts last seen for this person, whatever day that was, so the
    /// first open of a day paints at once. The returned thought belongs to
    /// the day it was cached for; on any other day it waits for live data.
    func load(userID: String, date: String) -> ConvexService.Collection? {
        let entry: Entry
        if let cached = lastStored, cached.userID == userID {
            entry = cached
        } else {
            guard let data = try? Data(contentsOf: fileURL),
                  let decoded = try? decoder.decode(Entry.self, from: data),
                  decoded.userID == userID
            else { return nil }
            lastStored = decoded
            entry = decoded
        }
        guard entry.date != date else { return entry.collection }

        return ConvexService.Collection(
            thoughts: entry.collection.thoughts,
            resurfacedId: nil
        )
    }

    func store(
        _ collection: ConvexService.Collection,
        userID: String,
        date: String
    ) {
        let entry = Entry(userID: userID, date: date, collection: collection)
        // Skip encoding + atomic disk write when live data equals what is already stored.
        if lastStored == entry { return }
        do {
            if !directoryPrepared {
                try fileManager.createDirectory(
                    at: directoryURL,
                    withIntermediateDirectories: true
                )
                directoryPrepared = true
            }
            let data = try encoder.encode(entry)
            try data.write(
                to: fileURL,
                options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
            )
            lastStored = entry
        } catch {
            directoryPrepared = false
            // A cache failure only costs the next fast paint.
        }
    }

    func clear() {
        lastStored = nil
        directoryPrepared = false
        try? fileManager.removeItem(at: directoryURL)
    }
}
