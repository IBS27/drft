import Foundation
import Observation
import SwiftUI

@MainActor
@Observable
final class CaptureModel {
    enum Phase: Equatable {
        case editing
        case fadingCapture
        case showingConfirmation
        case fadingConfirmation
    }

    var text = "" {
        didSet {
            if isListening, !isApplyingTranscript, text != oldValue {
                stopDictation()
            }
            // The field is emptied the moment a thought is kept, so words
            // that arrive while the confirmation plays are the next thought:
            // give the field back at once rather than finish the animation.
            if phase != .editing, !text.isEmpty {
                resumeEditing()
            }
        }
    }
    private(set) var isListening = false
    private(set) var phase: Phase = .editing
    private(set) var focusRequest = 0

    @ObservationIgnored private let captureQueue: CaptureQueue
    @ObservationIgnored private let ownerIDProvider: @MainActor () -> String?
    /// Made on the first Speak tap: the audio engine and speech recogniser
    /// are slow to set up, and most captures are typed.
    @ObservationIgnored private var dictationService: DictationService?
    @ObservationIgnored private var confirmationTask: Task<Void, Never>?
    @ObservationIgnored private var dictationTask: Task<Void, Never>?
    @ObservationIgnored private var isApplyingTranscript = false

    init(
        captureQueue: CaptureQueue,
        ownerIDProvider: @escaping @MainActor () -> String?
    ) {
        self.captureQueue = captureQueue
        self.ownerIDProvider = ownerIDProvider
    }

    static func hasVisibleContent(_ text: String) -> Bool {
        var sawNonASCII = false
        if let hit = text.utf8.withContiguousStorageIfAvailable({ buf -> Bool in
            for i in 0..<buf.count {
                let b = buf[i]
                if b > 0x20 && b < 0x7F { return true }
                if b >= 0x80 {
                    sawNonASCII = true
                    return false
                }
            }
            return false
        }) {
            if hit { return true }
            if !sawNonASCII { return false }
        }
        return text.contains { !$0.isWhitespace }
    }

    private var hasNonWhitespaceText: Bool {
        Self.hasVisibleContent(text)
    }

    var canKeep: Bool {
        phase == .editing && hasNonWhitespaceText
    }

    /// Nothing in progress: an empty field, not listening, no confirmation playing.
    var isIdle: Bool {
        phase == .editing && !isListening && !hasNonWhitespaceText
    }

    var isCaptureVisible: Bool {
        phase == .editing
    }

    var isConfirmationVisible: Bool {
        phase == .showingConfirmation
    }

    func toggleDictation() {
        guard phase == .editing else { return }

        if isListening {
            stopDictation()
            return
        }

        let existingText = text
        let separator = existingText.isEmpty || existingText.last?.isWhitespace == true ? "" : " "
        isListening = true

        let dictationService = dictationService ?? DictationService()
        self.dictationService = dictationService

        dictationTask?.cancel()
        dictationTask = Task { [weak self] in
            guard let self else { return }
            let started = await dictationService.start(
                onTranscript: { [weak self] transcript in
                    guard let self else { return }
                    isApplyingTranscript = true
                    text = existingText + separator + transcript
                    isApplyingTranscript = false
                },
                onStop: { [weak self] in
                    self?.isListening = false
                }
            )

            guard !Task.isCancelled else {
                if started {
                    dictationService.stop()
                }
                return
            }
            isListening = started
            dictationTask = nil
        }
    }

    func stopDictation() {
        dictationTask?.cancel()
        dictationTask = nil
        dictationService?.stop()
        if isListening {
            isListening = false
        }
    }

    /// Ends the confirmation early and hands the field back.
    private func resumeEditing() {
        confirmationTask?.cancel()
        confirmationTask = nil
        phase = .editing
    }

    func keep() {
        guard canKeep else { return }

        let capturedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        stopDictation()
        let persistTask = captureQueue.enqueue(
            text: capturedText,
            ownerID: ownerIDProvider()
        )

        confirmationTask?.cancel()
        phase = .fadingCapture
        // The words are the queue's now. Emptying the field here, not when
        // the confirmation ends, is what lets the next thought start during
        // it: the keyboard never left, and nothing typed is thrown away.
        text = ""
        // Said once the thought is on disk, whether or not the confirmation
        // is cut short by the next thought.
        Task {
            await persistTask.value
            AccessibilityNotification.Announcement("Thought kept").post()
        }
        confirmationTask = Task { [weak self] in
            do {
                try await Task.sleep(for: .milliseconds(250))
                // Wait for the off-main disk write to finish before confirming
                // "Kept" so a crash or kill can never lose a confirmed thought.
                await persistTask.value
                try Task.checkCancellation()
                guard let self else { return }
                phase = .showingConfirmation

                try await Task.sleep(for: .milliseconds(750))
                phase = .fadingConfirmation

                try await Task.sleep(for: .milliseconds(250))
                phase = .editing
                focusRequest += 1
                confirmationTask = nil
            } catch {
                return
            }
        }
    }
}
