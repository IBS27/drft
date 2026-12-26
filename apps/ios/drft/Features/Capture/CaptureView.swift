import SwiftUI

struct CaptureView: View {
    @Environment(\.accessibilityReduceMotion) private var accessibilityReduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.scenePhase) private var scenePhase
    private let authService: AuthService
    private let convexService: ConvexService
    @State private var model: CaptureModel
    @State private var settingsArePresented = false
    @State private var listeningPulse = false
    @State private var dayLabel = ShelfFormatting.captureDay()
    @State private var focusTask: Task<Void, Never>?
    @FocusState private var inputIsFocused: Bool
    private let focusRequest: Int
    private let isPresented: Bool
    private let onShelfDragChanged: (CGFloat) -> Void
    private let onRevealShelf: () -> Void
    private let onIdleChanged: (Bool) -> Void

    init(
        captureQueue: CaptureQueue,
        authService: AuthService,
        convexService: ConvexService,
        focusRequest: Int,
        isPresented: Bool,
        onShelfDragChanged: @escaping (CGFloat) -> Void,
        onRevealShelf: @escaping () -> Void,
        onIdleChanged: @escaping (Bool) -> Void
    ) {
        self.authService = authService
        self.convexService = convexService
        self.focusRequest = focusRequest
        self.isPresented = isPresented
        self.onShelfDragChanged = onShelfDragChanged
        self.onRevealShelf = onRevealShelf
        self.onIdleChanged = onIdleChanged
        _model = State(
            initialValue: CaptureModel(
                captureQueue: captureQueue,
                ownerIDProvider: { [weak authService] in
                    authService?.captureOwnerID
                }
            )
        )
    }

    var body: some View {
        @Bindable var model = model

        ZStack {
            Stillness.page.ignoresSafeArea()

            VStack(spacing: 0) {
                HomeHeader(onShowShelf: showShelf, onOpenSettings: openSettings)

                Spacer(minLength: 28)
                    .frame(maxHeight: 56)

                VStack(alignment: .leading, spacing: 22) {
                    // The day only: the status bar already shows the time.
                    // Updated on midnight rollover, foreground return, and TZ change
                    // instead of a 60-second TimelineView timer.
                    Text(dayLabel)
                        .font(StillnessType.meta)
                        .foregroundStyle(Stillness.chromeLabel)

                    TextField(
                        "",
                        text: $model.text,
                        // Hidden while a kept thought is confirmed: the
                        // field is already empty then, and the prompt
                        // should not flash in as the words leave.
                        prompt: Text("Write a thought…")
                            .foregroundStyle(
                                model.isCaptureVisible ? Stillness.placeholder : Color.clear
                            ),
                        axis: .vertical
                    )
                        .textFieldStyle(.plain)
                        .textInputAutocapitalization(.never)
                        .font(StillnessType.captureThought)
                        .tracking(StillnessType.captureThoughtTracking)
                        .lineSpacing(StillnessType.captureThoughtLineSpacing)
                        .multilineTextAlignment(.leading)
                        .foregroundStyle(Stillness.ink)
                        .tint(Stillness.caret)
                        .focused($inputIsFocused)
                        .lineLimit(1...(dynamicTypeSize.isAccessibilitySize ? 8 : 5))
                        .submitLabel(.return)
                        .accessibilityLabel("Thought")
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, StillnessSpacing.gutter)

                Spacer(minLength: 28)
            }
            .opacity(model.isCaptureVisible ? 1 : 0)
            .animation(
                model.isCaptureVisible
                    ? .easeIn(duration: 0.18)
                    : .easeOut(duration: 0.25),
                value: model.isCaptureVisible
            )
            .allowsHitTesting(model.isCaptureVisible)

            NowDot()
                .scaleEffect(
                    accessibilityReduceMotion || model.phase != .fadingCapture
                        ? 1
                        : 0.6
                )
                .animation(
                    accessibilityReduceMotion
                        ? nil
                        : .spring(response: 0.4, dampingFraction: 0.8),
                    value: model.phase
                )
                .opacity(model.isConfirmationVisible ? 1 : 0)
                .animation(
                    model.phase == .fadingConfirmation
                        ? .easeOut(duration: 0.25)
                        : .easeIn(duration: 0.15),
                    value: model.phase
                )
                .accessibilityHidden(true)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            actionRow
        }
        .sensoryFeedback(.impact(weight: .light), trigger: model.phase) { _, phase in
            phase == .fadingCapture
        }
        .simultaneousGesture(shelfDragGesture)
        .task {
            while !Task.isCancelled {
                let nextDay = ShelfFormatting.startOfNextDay(after: .now)
                let delay = max(1, nextDay.timeIntervalSinceNow)
                do {
                    try await Task.sleep(for: .seconds(delay))
                } catch {
                    return
                }
                refreshDayLabel()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .NSSystemTimeZoneDidChange)) { _ in
            ShelfFormatting.invalidateEnvironmentCache()
            refreshDayLabel()
        }
        .onChange(of: focusRequest) { _, _ in
            if settingsArePresented {
                settingsArePresented = false
                return
            }
            requestFocus(forceReset: true)
        }
        .onChange(of: isPresented, initial: true) { _, isPresented in
            guard isPresented else {
                focusTask?.cancel()
                if inputIsFocused { inputIsFocused = false }
                model.stopDictation()
                return
            }
            requestFocus(forceReset: false)
        }
        .onChange(of: model.isIdle, initial: true) { _, isIdle in
            onIdleChanged(isIdle)
        }
        .onChange(of: model.focusRequest) {
            requestFocus(forceReset: false)
        }
        .onChange(of: model.isListening, initial: true) { _, isListening in
            updateListeningPulse(isListening: isListening)
        }
        .onChange(of: accessibilityReduceMotion) {
            updateListeningPulse(isListening: model.isListening)
        }
        .onDisappear {
            focusTask?.cancel()
            model.stopDictation()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                refreshDayLabel()
                guard isPresented else { return }
                requestFocus(forceReset: false)
            } else {
                focusTask?.cancel()
                model.stopDictation()
            }
        }
        .sheet(isPresented: $settingsArePresented, onDismiss: {
            requestFocus(forceReset: true)
        }) {
            SettingsView(
                authService: authService,
                convexService: convexService
            )
                .presentationBackground(Stillness.page)
                .presentationDragIndicator(.visible)
        }
    }

    private func refreshDayLabel() {
        let updated = ShelfFormatting.captureDay()
        if dayLabel != updated {
            dayLabel = updated
        }
    }

    /// Coalesces focus requests so launch, presentation, and scene activation
    /// don't bounce the keyboard off and back on.
    private func requestFocus(forceReset: Bool) {
        guard isPresented, !settingsArePresented else { return }
        if inputIsFocused && !forceReset { return }
        focusTask?.cancel()
        if forceReset && inputIsFocused {
            inputIsFocused = false
        }
        focusTask = Task { @MainActor in
            await Task.yield()
            guard !Task.isCancelled, isPresented, !settingsArePresented else { return }
            if !inputIsFocused {
                inputIsFocused = true
            }
        }
    }

    private func showShelf() {
        inputIsFocused = false
        model.stopDictation()
        onRevealShelf()
    }

    private func openSettings() {
        model.stopDictation()
        settingsArePresented = true
    }

    // Speak at the leading edge, Keep at the trailing edge, under the
    // left-aligned words.
    private var actionRow: some View {
        HStack(spacing: 12) {
            Button {
                model.toggleDictation()
            } label: {
                speakLabel
            }
            .buttonStyle(PillButtonStyle(
                kind: model.isListening ? .outline : .line,
                edge: Stillness.controlEdge
            ))
            .accessibilityLabel(model.isListening ? "Stop listening" : "Speak")

            Spacer(minLength: 12)

            Button {
                model.keep()
            } label: {
                Text("Keep")
            }
            .buttonStyle(PillButtonStyle(kind: .primary, horizontalPadding: 24, edge: Stillness.controlEdge))
            .disabled(!model.canKeep)
            .accessibilityLabel("Keep")
        }
        .padding(.horizontal, StillnessSpacing.gutter)
        .padding(.bottom, 12)
        .opacity(model.isCaptureVisible ? 1 : 0)
        .animation(
            model.isCaptureVisible
                ? .easeIn(duration: 0.18)
                : .easeOut(duration: 0.25),
            value: model.isCaptureVisible
        )
        .allowsHitTesting(model.isCaptureVisible)
    }

    private var shelfDragGesture: some Gesture {
        DragGesture(minimumDistance: 4, coordinateSpace: .local)
            .onChanged { value in
                guard isPresented, model.phase == .editing else { return }
                let vertical = value.translation.height
                let horizontal = abs(value.translation.width)
                guard vertical > 0, vertical > horizontal else { return }

                if vertical > 8 {
                    inputIsFocused = false
                    model.stopDictation()
                }
                onShelfDragChanged(vertical)
            }
            .onEnded { value in
                guard isPresented, model.phase == .editing else {
                    onShelfDragChanged(0)
                    return
                }
                let vertical = value.translation.height
                let horizontal = abs(value.translation.width)
                let predictedVertical = value.predictedEndTranslation.height
                let isVerticalPull = vertical > 0 && vertical > horizontal
                let isCommitted = vertical > 110 || predictedVertical > 190

                if isVerticalPull && isCommitted {
                    inputIsFocused = false
                    onRevealShelf()
                } else {
                    onShelfDragChanged(0)
                }
            }
    }

    @ViewBuilder
    private var speakLabel: some View {
        if model.isListening {
            HStack(spacing: 8) {
                if accessibilityReduceMotion {
                    NowDot(diameter: 8)
                } else {
                    NowDot(diameter: 8)
                        .scaleEffect(listeningPulse ? 1 : 0.72)
                        .opacity(listeningPulse ? 1 : 0.55)
                }
                Text("Listening")
            }
        } else {
            HStack(spacing: 8) {
                // A voice glyph, not a microphone: the keyboard's own dictation key sits just below.
                EmberIcon(.waveform, size: 16)
                Text("Speak")
            }
        }
    }

    private func updateListeningPulse(isListening: Bool) {
        guard isListening else {
            withAnimation(.easeOut(duration: 0.15)) {
                listeningPulse = false
            }
            return
        }

        guard !accessibilityReduceMotion else {
            listeningPulse = true
            return
        }

        listeningPulse = false
        withAnimation(.easeInOut(duration: 1.1).repeatForever(autoreverses: true)) {
            listeningPulse = true
        }
    }
}
