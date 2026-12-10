import Combine
import Observation
import SwiftUI

@MainActor
@Observable
private final class ThoughtModel {
    private(set) var thought: ConvexService.Thought?

    @ObservationIgnored private var thoughtSubscription: AnyCancellable?
    @ObservationIgnored private var subscribedThoughtID: String?

    func subscribe(thoughtID: String, convexService: ConvexService) {
        guard thoughtID != subscribedThoughtID else { return }
        subscribedThoughtID = thoughtID
        thoughtSubscription?.cancel()
        thought = convexService.cachedThought(id: thoughtID)

        thoughtSubscription = convexService.thought(id: thoughtID)
            .receive(on: DispatchQueue.main)
            .sink(
                receiveCompletion: { _ in },
                receiveValue: { [weak self, weak convexService] thought in
                    guard let self, subscribedThoughtID == thoughtID else { return }
                    if self.thought != thought {
                        self.thought = thought
                    }
                    if let thought {
                        convexService?.cacheThought(thought)
                    }
                }
            )
    }
}

private struct SetAsideState {
    let connection: ConvexService.Connection
    let index: Int
    var failed: Bool
}

private struct RestoredConnection {
    let connection: ConvexService.Connection
    let index: Int
}

struct ThoughtView: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let convexService: ConvexService
    @State private var model = ThoughtModel()
    @State private var isEnteringClosingLine = false
    @State private var closingLine = ""
    @State private var isSendingToRest = false
    @State private var isLeaving = false
    @State private var thoughtPath: [String]
    @State private var setAside: SetAsideState?
    @State private var restoredConnection: RestoredConnection?
    @State private var setAsideToken = UUID()
    @State private var navigationEpoch = UUID()
    @State private var dismissTask: Task<Void, Never>?
    @FocusState private var closingLineIsFocused: Bool

    let thoughtID: String
    let onBack: () -> Void

    init(
        thoughtID: String,
        convexService: ConvexService,
        onBack: @escaping () -> Void
    ) {
        self.thoughtID = thoughtID
        self.convexService = convexService
        self.onBack = onBack
        _thoughtPath = State(initialValue: [thoughtID])
    }

    var body: some View {
        ZStack {
            Stillness.page.ignoresSafeArea()

            VStack(spacing: 0) {
                ZStack {
                    HStack {
                        Button {
                            goBack()
                        } label: {
                            EmberIcon(.arrowLeft, size: 20)
                        }
                        .buttonStyle(IconButtonStyle())
                        .accessibilityLabel(
                            thoughtPath.count > 1 ? "Back to thought" : "Back to shelf"
                        )

                        Spacer()
                    }

                    if let thought = model.thought {
                        Text(ShelfFormatting.captureLine(for: thought.createdAt))
                            .font(StillnessType.meta)
                            .foregroundStyle(Stillness.chromeLabel)
                            .lineLimit(1)
                            // Beside the way back, as on the web.
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.leading, 48)
                            .allowsHitTesting(false)
                            .opacity(isLeaving ? 0 : 1)
                            .animation(.easeOut(duration: 0.24), value: isLeaving)
                    }
                }
                // The arrow's tip (2pt inside its 20pt icon, centred in a
                // 44pt tap frame) lands on the 24pt gutter.
                .padding(.leading, StillnessSpacing.gutter - 14)
                .padding(.trailing, 8)
                .frame(height: 56)

                GeometryReader { geometry in
                    ScrollView {
                        if let thought = model.thought {
                            thoughtContent(
                                thought,
                                availableWidth: geometry.size.width,
                                minimumHeight: geometry.size.height
                            )
                            .opacity(isLeaving ? 0 : 1)
                            .animation(.easeOut(duration: 0.24), value: isLeaving)
                        }
                    }
                    .scrollIndicators(.hidden)
                    .scrollDismissesKeyboard(.interactively)
                }
            }
        }
        .tint(Stillness.now)
        .task(id: activeThoughtID) {
            resetTransientState()
            model.subscribe(
                thoughtID: activeThoughtID,
                convexService: convexService
            )
        }
        // Once the subscription itself carries the restored connection the
        // optimistic overlay has done its job — dropping it here keeps a
        // later dismissal from another device from being papered over.
        .onChange(of: model.thought?.connections) { _, connections in
            guard let restored = restoredConnection,
                  connections?.contains(where: { $0._id == restored.connection._id }) == true
            else { return }
            restoredConnection = nil
        }
    }

    private var activeThoughtID: String {
        thoughtPath.last ?? thoughtID
    }

    private func thoughtContent(
        _ thought: ConvexService.Thought,
        availableWidth: CGFloat,
        minimumHeight: CGFloat
    ) -> some View {
        VStack(spacing: 0) {
            // Your words start near the top, where reading starts; what
            // it's near and what you can do with it follow directly.
            Color.clear.frame(height: 24)

            // Your words, exactly as captured, left-aligned as on the web's
            // phone layout.
            // Longer thoughts step down a size, so a paragraph reads as
            // writing rather than a headline.
            let textCount = thought.text.count
            Text(thought.text)
                .font(textCount > 240
                    ? .geist(19, relativeTo: .body)
                    : textCount > 90
                        ? .geist(23, relativeTo: .title3)
                        : StillnessType.readingThought)
                .tracking(textCount > 90 ? -0.2 : StillnessType.readingThoughtTracking)
                .lineSpacing(textCount > 240 ? 6 : StillnessType.readingThoughtLineSpacing)
                .multilineTextAlignment(.leading)
                .foregroundStyle(Stillness.ink)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)

            if thought.lastReturnedAt != nil || thought.status == .resting {
                HStack(spacing: 8) {
                    if let lastReturnedAt = thought.lastReturnedAt {
                        // History, not a control: plain words in the accent.
                        HStack(spacing: 6) {
                            EmberIcon(.arrowBendUpLeft, size: 14)
                            Text(returnedLabel(for: lastReturnedAt))
                        }
                        .font(StillnessType.caption)
                        .foregroundStyle(
                            ShelfFormatting.group(for: lastReturnedAt, now: .now) == .today
                                ? Stillness.nowInk
                                : Stillness.chromeLabel
                        )
                        .frame(minHeight: 28)
                    }

                    if thought.status == .resting {
                        Chip(kind: .quiet) {
                            EmberIcon(.moon, size: 14)
                            Text("Set down")
                            if let restedAt = thought.restedAt {
                                Text(ShelfFormatting.ageLabel(for: restedAt))
                                    .font(StillnessType.caption)
                                    .monospacedDigit()
                                    .foregroundStyle(Stillness.chromeLabel)
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 18)
            }

            if thought.status == .resting, let restingNote = thought.restingNote {
                Text(restingNote)
                    .font(StillnessType.body)
                    .lineSpacing(5)
                    .foregroundStyle(Stillness.chromeLabel)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 12)
            }

            // What you can do with it, right under it.
            if thought.status == .open {
                // On the pill's own baseline: the label is centred in the
                // pill, so Held sits on its centreline at any text size.
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    // Held is set on the web; here it is shown, not changed.
                    if let heldAt = thought.heldAt {
                        // Read-only here, so it reads as a fact, not a control:
                        // only "Let it rest" looks pressable.
                        HStack(spacing: 6) {
                            EmberIcon(.bookmarkSimpleFill, size: 13)
                            Text("Held · \(heldAge(heldAt))")
                        }
                        .font(.geist(14.5, .regular, relativeTo: .subheadline))
                        .foregroundStyle(Stillness.chromeLabel)
                        .padding(.trailing, 10)
                        .accessibilityElement(children: .combine)
                    }
                    restControls
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 20)
            }

            let connections = displayedConnections(for: thought)
            if !connections.isEmpty {
                relatedThoughts(
                    connections,
                    width: max(0, availableWidth - 48)
                )
            } else {
                // Said plainly, so the page doesn't look half-loaded.
                Text("No echoes yet")
                    .font(StillnessType.caption)
                    .foregroundStyle(Stillness.chromeLabel)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 32)
            }

            if let setAside {
                setAsideStatus(setAside)
                    .padding(.top, 12)
            }

            Spacer(minLength: 34)
        }
        .frame(maxWidth: .infinity)
        .frame(minHeight: minimumHeight)
        .padding(.horizontal, 24)
    }

    private func returnedLabel(for milliseconds: Double) -> String {
        let date = Date(timeIntervalSince1970: milliseconds / 1000)
        let age = switch ShelfFormatting.group(for: milliseconds, now: .now) {
        case .today: "today"
        case .thisWeek: date.formatted(.dateTime.weekday(.wide))
        case .earlier: ShelfFormatting.ageLabel(for: milliseconds)
        }
        return "Returned \(age)"
    }

    private func displayedConnections(
        for thought: ConvexService.Thought
    ) -> [ConvexService.Connection] {
        var connections = thought.connections

        if let restoredConnection,
           !connections.contains(where: { $0._id == restoredConnection.connection._id }) {
            connections.insert(
                restoredConnection.connection,
                at: min(restoredConnection.index, connections.count)
            )
        }

        if let setAside, !setAside.failed {
            connections.removeAll { $0._id == setAside.connection._id }
        }

        return connections
    }

    private func relatedThoughts(
        _ connections: [ConvexService.Connection],
        width: CGFloat
    ) -> some View {
        // Secondary navigation, not another card: a plain divided list on
        // the page, its text on the title's left edge.
        VStack(alignment: .leading, spacing: 10) {
            Text("Related thoughts")
                .font(StillnessType.groupLabel)
                .foregroundStyle(Stillness.chromeText)
                .accessibilityAddTraits(.isHeader)

            let relatedTextWidth: CGFloat? = (!dynamicTypeSize.isAccessibilitySize && width > 0)
                ? max(0, width - 96 - 12 - 2)
                : nil
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(connections.enumerated()), id: \.element._id) { index, connection in
                    Hairline(thickness: Hairline.separatorThickness)

                    RelatedThoughtRow(
                        connection: connection,
                        width: width,
                        textWidth: relatedTextWidth,
                        metadata: connection.otherStatus == .resting
                            ? nil
                            : ShelfFormatting.ageLabel(
                                for: connection.otherCreatedAt
                            ),
                        onPrefetch: {
                            convexService.prewarmThought(id: connection.otherId)
                        },
                        onOpen: { openRelatedThought(connection.otherId) },
                        onSetAside: { setRelatedThoughtAside(connection, index: index) }
                    )
                }
            }
            .frame(width: width)
        }
        .frame(width: width, alignment: .leading)
        .padding(.top, 32)
    }

    private func setAsideStatus(_ state: SetAsideState) -> some View {
        HStack(spacing: 4) {
            Text(
                state.failed
                    ? "Couldn't set the related thought aside."
                    : "Related thought set aside."
            )
            .font(StillnessType.caption)
            .foregroundStyle(state.failed ? Stillness.nowInk : Stillness.chromeLabel)

            if !state.failed {
                Button("Undo", action: undoSetAside)
                    .buttonStyle(UndoButtonStyle())
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func openRelatedThought(_ id: String) {
        guard id != activeThoughtID else { return }
        convexService.prewarmThought(id: id)
        withAnimation(.easeInOut(duration: 0.22)) {
            thoughtPath.append(id)
        }
    }

    private func setRelatedThoughtAside(
        _ connection: ConvexService.Connection,
        index: Int
    ) {
        let token = UUID()
        setAsideToken = token
        restoredConnection = nil
        setAside = SetAsideState(
            connection: connection,
            index: index,
            failed: false
        )

        dismissTask = Task { @MainActor in
            do {
                try await convexService.dismissConnection(id: connection._id)
            } catch {
                guard setAsideToken == token else { return }
                setAside?.failed = true
            }
        }

        Task { @MainActor in
            try? await Task.sleep(for: .seconds(8))
            guard setAsideToken == token else { return }
            setAside = nil
        }
    }

    private func undoSetAside() {
        guard let setAside, !setAside.failed else { return }
        setAsideToken = UUID()
        restoredConnection = RestoredConnection(
            connection: setAside.connection,
            index: setAside.index
        )
        self.setAside = nil

        let dismissal = dismissTask
        Task { @MainActor in
            // The undo must land after the dismissal it reverses — racing
            // them lets a late dismissal commit win and swallow the undo.
            await dismissal?.value
            do {
                try await convexService.undismissConnection(
                    id: setAside.connection._id
                )
            } catch {
                guard restoredConnection?.connection._id
                    == setAside.connection._id else { return }
                restoredConnection = nil
            }
        }
    }

    private func goBack() {
        guard thoughtPath.count > 1 else {
            onBack()
            return
        }
        withAnimation(.easeInOut(duration: 0.22)) {
            thoughtPath.removeLast(1)
        }
    }

    private func resetTransientState() {
        isEnteringClosingLine = false
        closingLine = ""
        isSendingToRest = false
        isLeaving = false
        navigationEpoch = UUID()
        setAsideToken = UUID()
        setAside = nil
        restoredConnection = nil
    }

    @ViewBuilder
    private var restControls: some View {
        if isEnteringClosingLine {
            VStack(spacing: 12) {
                TextField(
                    "",
                    text: $closingLine,
                    prompt: Text("Where it landed (optional)")
                        .foregroundStyle(Stillness.chromeLabel)
                )
                    .textFieldStyle(.plain)
                    .textInputAutocapitalization(.never)
                    .font(StillnessType.body)
                    .foregroundStyle(Stillness.ink)
                    .lineLimit(1)
                    .submitLabel(.return)
                    .focused($closingLineIsFocused)
                    .onSubmit(sendToRest)
                    .disabled(isSendingToRest)
                    .padding(.horizontal, 16)
                    .frame(height: 44)
                    .background(
                        Stillness.surface,
                        in: RoundedRectangle(
                            cornerRadius: StillnessSpacing.cardRadius,
                            style: .continuous
                        )
                    )
                    .overlay {
                        RoundedRectangle(
                            cornerRadius: StillnessSpacing.cardRadius,
                            style: .continuous
                        )
                        .strokeBorder(
                            closingLineIsFocused ? Stillness.nowEdge : Stillness.hairline,
                            lineWidth: 1
                        )
                    }
                    .accessibilityLabel("Where it landed (optional)")

                HStack(spacing: 8) {
                    Button("Set it down", action: sendToRest)
                        .buttonStyle(PillButtonStyle(kind: .primary))
                        .disabled(isSendingToRest)

                    Button("Not yet") {
                        closingLineIsFocused = false
                        isEnteringClosingLine = false
                    }
                    .buttonStyle(PillButtonStyle(kind: .quiet, horizontalPadding: 16))
                    .disabled(isSendingToRest)
                }
            }
            .frame(maxWidth: 360)
        } else {
            Button {
                isEnteringClosingLine = true
                Task { @MainActor in
                    await Task.yield()
                    closingLineIsFocused = true
                }
            } label: {
                HStack(spacing: 8) {
                    EmberIcon(.moon, size: 16)
                    Text("Let it rest")
                }
            }
            .buttonStyle(PillButtonStyle(kind: .neutral))
        }
    }

    private func sendToRest() {
        guard !isSendingToRest else { return }
        isSendingToRest = true
        closingLineIsFocused = false
        let trimmed = closingLine.trimmingCharacters(in: .whitespacesAndNewlines)
        // The task outlives navigation, so it must only steer the visit it
        // was started on — the epoch changes on every move, so even leaving
        // and returning to the same thought orphans it.
        let submittedID = activeThoughtID
        let epoch = navigationEpoch

        Task { @MainActor in
            do {
                try await convexService.rest(
                    thoughtID: submittedID,
                    closingLine: trimmed.isEmpty ? nil : trimmed
                )
                guard epoch == navigationEpoch else { return }
                isLeaving = true
                try? await Task.sleep(for: .milliseconds(240))
                guard epoch == navigationEpoch else { return }
                onBack()
            } catch {
                guard epoch == navigationEpoch else { return }
                isSendingToRest = false
            }
        }
    }
}

private struct UndoButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(StillnessType.captionEmphasis)
            .foregroundStyle(Stillness.nowInk)
            .padding(.horizontal, 10)
            .frame(minHeight: 44)
            .background {
                Capsule()
                    .fill(configuration.isPressed ? Stillness.nowTint : .clear)
                    .frame(height: 28)
            }
            .contentShape(Rectangle())
    }
}

private struct RelatedThoughtRow: View {
    @State private var settledOffset: CGFloat = 0
    @GestureState private var dragOffset: CGFloat = 0

    let connection: ConvexService.Connection
    let width: CGFloat
    let textWidth: CGFloat?
    /// The capture age, or nil when the related thought is set down.
    let metadata: String?
    let onPrefetch: () -> Void
    let onOpen: () -> Void
    let onSetAside: () -> Void

    private let actionWidth: CGFloat = 112

    var body: some View {
        // The date and chevron sit on the first line, in one fixed column,
        // so a two-line thought doesn't float them between its lines.
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            WordTruncatedText(
                text: connection.otherText,
                face: StillnessType.bodyFace,
                lineSpacing: StillnessType.bodyLineSpacing,
                measuredWidth: textWidth
            )
            .foregroundStyle(Stillness.ink)

            HStack(alignment: .firstTextBaseline, spacing: 12) {
                if let metadata {
                    Text(metadata)
                        .monospacedDigit()
                } else {
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        CaptionLineIcon(icon: .moon, size: 13)
                        Text("Set down")
                    }
                }

                CaptionLineIcon(icon: .caretRight, size: 12)
                    .foregroundStyle(Stillness.faint)
            }
            .font(StillnessType.caption)
            .foregroundStyle(Stillness.chromeLabel)
            .lineLimit(1)
            .frame(minWidth: 96, alignment: .trailing)
        }
        .padding(.vertical, 14)
        .padding(.trailing, 2)
        .contentShape(Rectangle())
        .onTapGesture(perform: onOpen)
        .frame(width: width, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        // The page itself, so the row covers its swipe action at rest.
        .background(Stillness.page)
        // One element per row; without this each text child carried the
        // row's label and VoiceOver read every related thought twice. The
        // swipe-revealed button below stays out; Set aside is the named
        // action here instead.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
        .accessibilityHint("Opens related thought")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { onOpen() }
        .accessibilityAction(named: Text("Set aside"), onSetAside)
        .offset(x: rowOffset)
        .background(alignment: .trailing) {
            Button {
                onSetAside()
            } label: {
                HStack(spacing: 6) {
                    EmberIcon(.x, size: 14)
                    Text("Set aside")
                }
                .font(StillnessType.captionEmphasis)
                .foregroundStyle(Stillness.nowInk)
                .frame(width: actionWidth)
                .frame(maxHeight: .infinity)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .background(Stillness.nowTint)
            .opacity(actionRevealProgress)
            .accessibilityHidden(actionRevealProgress < 0.5)
        }
        .frame(width: width)
        .clipped()
        .contentShape(Rectangle())
        .simultaneousGesture(
            LongPressGesture(minimumDuration: 0).onEnded { _ in
                onPrefetch()
            }
        )
        .simultaneousGesture(swipeGesture)
        .onChange(of: connection._id) { _, _ in
            settledOffset = 0
        }
    }

    private var accessibilityText: String {
        "\(connection.otherText), \(metadata ?? "set down")"
    }

    private var rowOffset: CGFloat {
        min(0, max(-actionWidth, settledOffset + dragOffset))
    }

    private var actionRevealProgress: CGFloat {
        min(1, max(0, -rowOffset / actionWidth))
    }

    private var swipeGesture: some Gesture {
        DragGesture(minimumDistance: 12)
            .updating($dragOffset) { value, state, _ in
                guard abs(value.translation.width) > abs(value.translation.height) else {
                    return
                }
                state = value.translation.width
            }
            .onEnded { value in
                guard abs(value.translation.width) > abs(value.translation.height) else {
                    return
                }
                let proposedOffset = min(
                    0,
                    max(
                        -actionWidth,
                        settledOffset + value.predictedEndTranslation.width
                    )
                )
                withAnimation(.easeOut(duration: 0.2)) {
                    settledOffset = proposedOffset < -actionWidth / 2
                        ? -actionWidth
                        : 0
                }
            }
    }
}

// How long a thought has been held, in the web's words: "today",
// "3 days", "2 weeks".
@MainActor
private func heldAge(_ heldAt: Double, now: Date = .now) -> String {
    let days = ShelfFormatting.calendarDays(from: heldAt, to: now)
    func unit(_ n: Int, _ word: String) -> String { "\(n) \(word)\(n == 1 ? "" : "s")" }
    if days <= 0 { return "today" }
    if days < 7 { return unit(days, "day") }
    if days < 30 { return unit(days / 7, "week") }
    if days < 365 { return unit(days / 30, "month") }
    return unit(days / 365, "year")
}
