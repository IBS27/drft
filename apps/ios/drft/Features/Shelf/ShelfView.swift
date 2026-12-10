import Combine
import Observation
import SwiftUI

private struct ShelfRowItem: Identifiable, Equatable {
    let thought: ConvexService.CollectionThought
    let age: String

    var id: String { thought.id }
}

private struct ShelfSection: Identifiable, Equatable {
    let group: ShelfGroup
    let items: [ShelfRowItem]

    var id: String { group.label }
}

@MainActor
private struct ShelfLayout: Equatable {
    let returnedThought: ConvexService.CollectionThought?
    let sections: [ShelfSection]

    init(collection: ConvexService.Collection?, context: ShelfFormatting.DayContext) {
        guard let collection else {
            returnedThought = nil
            sections = []
            return
        }

        var returned: ConvexService.CollectionThought?
        var todayItems: [ShelfRowItem] = []
        var weekItems: [ShelfRowItem] = []
        var earlierItems: [ShelfRowItem] = []

        for thought in collection.thoughts {
            if thought.id == collection.resurfacedId {
                returned = thought
                continue
            }
            let group = ShelfFormatting.group(for: thought.createdAt, context: context)
            let age = ShelfFormatting.ageLabel(for: thought.createdAt, group: group, context: context)
            let item = ShelfRowItem(thought: thought, age: age)
            switch group {
            case .today: todayItems.append(item)
            case .thisWeek: weekItems.append(item)
            case .earlier: earlierItems.append(item)
            }
        }

        returnedThought = returned
        var built: [ShelfSection] = []
        built.reserveCapacity(3)
        if !todayItems.isEmpty { built.append(ShelfSection(group: .today, items: todayItems)) }
        if !weekItems.isEmpty { built.append(ShelfSection(group: .thisWeek, items: weekItems)) }
        if !earlierItems.isEmpty { built.append(ShelfSection(group: .earlier, items: earlierItems)) }
        sections = built
    }
}

@MainActor
@Observable
private final class ShelfModel {
    private(set) var collection: ConvexService.Collection?
    private(set) var layout: ShelfLayout

    @ObservationIgnored private var dayContext: ShelfFormatting.DayContext
    @ObservationIgnored private var subscription: AnyCancellable?
    @ObservationIgnored private var subscriptionKey: String?
    @ObservationIgnored private var displayKey: String?
    @ObservationIgnored private var liveKey: String?
    @ObservationIgnored private var cacheTask: Task<Void, Never>?

    init() {
        let initial = ShelfFormatting.dayContext()
        dayContext = initial
        layout = ShelfLayout(collection: nil, context: initial)
    }

    func updateDayContext(_ nextContext: ShelfFormatting.DayContext) {
        guard nextContext != dayContext else { return }
        dayContext = nextContext
        layout = ShelfLayout(collection: collection, context: nextContext)
    }

    private func applyCollection(_ nextCollection: ConvexService.Collection?) {
        guard nextCollection != collection else { return }
        collection = nextCollection
        layout = ShelfLayout(collection: nextCollection, context: dayContext)
    }

    func activate(
        date: String,
        displayUserID: String?,
        authenticatedUserID: String?,
        convexService: ConvexService
    ) {
        guard let displayUserID else {
            displayKey = nil
            liveKey = nil
            applyCollection(nil)
            cacheTask?.cancel()
            subscription?.cancel()
            subscription = nil
            subscriptionKey = nil
            return
        }

        let key = "\(displayUserID)|\(date)"
        if key != displayKey {
            displayKey = key
            liveKey = nil
            applyCollection(nil)
            cacheTask?.cancel()
            cacheTask = Task { @MainActor [weak self] in
                let cached = await convexService.cachedCollection(
                    userID: displayUserID,
                    date: date
                )
                guard !Task.isCancelled,
                    self?.displayKey == key,
                    self?.liveKey != key
                else { return }
                self?.applyCollection(cached)
            }
        }

        guard let authenticatedUserID else {
            subscription?.cancel()
            subscription = nil
            subscriptionKey = nil
            return
        }

        let nextSubscriptionKey = "\(authenticatedUserID)|\(date)"
        guard nextSubscriptionKey != subscriptionKey else { return }
        subscriptionKey = nextSubscriptionKey
        subscription?.cancel()
        subscription = convexService.collection(date: date)
            .receive(on: DispatchQueue.main)
            .sink(
                receiveCompletion: { _ in },
                receiveValue: { [weak self, weak convexService] collection in
                    guard let self, self.displayKey == key else { return }
                    let changed = collection != self.collection
                    liveKey = key
                    if changed {
                        applyCollection(collection)
                    }
                    guard changed, let convexService else { return }
                    Task {
                        await convexService.cacheCollection(
                            collection,
                            userID: authenticatedUserID,
                            date: date
                        )
                    }
                }
            )
    }
}

struct ShelfView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let authService: AuthService
    private let convexService: ConvexService
    @State private var model = ShelfModel()
    @State private var dayContext = ShelfFormatting.dayContext()
    @State private var hasBeenVisible = false
    @State private var scrollWidth: CGFloat = 0
    @State private var settingsArePresented = false
    @State private var selectedThoughtID: String?

    let isVisible: Bool
    let onCatchThought: () -> Void

    init(
        authService: AuthService,
        convexService: ConvexService,
        isVisible: Bool,
        onCatchThought: @escaping () -> Void
    ) {
        self.authService = authService
        self.convexService = convexService
        self.isVisible = isVisible
        self.onCatchThought = onCatchThought
    }

    private var rowTextWidth: CGFloat? {
        guard !dynamicTypeSize.isAccessibilitySize, scrollWidth > 0 else { return nil }
        return max(0, scrollWidth - 16 - 32 - 20 - 72)
    }

    private var backTodayTextWidth: CGFloat? {
        guard !dynamicTypeSize.isAccessibilitySize, scrollWidth > 0 else { return nil }
        return max(0, scrollWidth - 16 - 32 - 32 - 12 - 13)
    }

    var body: some View {
        ZStack {
            Stillness.page.ignoresSafeArea()

            // Mount once on first reveal and keep warm across pulls so the
            // ScrollView + LazyVStack never tear down and rebuild on drag.
            if hasBeenVisible || isVisible {
                let layout = model.layout

                VStack(spacing: 0) {
                    HomeHeader {
                        settingsArePresented = true
                    }

                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            if let returnedThought = layout.returnedThought {
                                // Edges on the dividers' line, like an inset group.
                                backToday(returnedThought)
                                    .padding(.horizontal, 16)
                                    .padding(.bottom, 4)
                            }

                            ForEach(layout.sections) { section in
                                sectionHeader(section)
                                ForEach(Array(section.items.enumerated()), id: \.element.id) { index, item in
                                    if index > 0 {
                                        Hairline(thickness: Hairline.separatorThickness)
                                            .padding(.horizontal, 16)
                                    }
                                    thoughtRow(item)
                                }
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.top, 8)
                        // Past the band and its fade (the inset below), so
                        // the last row always scrolls fully clear of both.
                        .padding(.bottom, Self.bandFade + 4)
                    }
                    .scrollIndicators(.hidden)
                    .onGeometryChange(for: CGFloat.self, of: \.size.width) { width in
                        if width > 0, abs(width - scrollWidth) > 0.5 {
                            scrollWidth = width
                        }
                    }
                    // A bounded band at the bottom, inset into the scroll
                    // view itself: the list scrolls to end above it, so no
                    // row ever sits under the button.
                    .safeAreaInset(edge: .bottom, spacing: 0) {
                        catchThoughtAffordance
                    }
                }
                .opacity(isVisible ? 1 : 0)
                .allowsHitTesting(isVisible)
                .accessibilityHidden(!isVisible)
            }

            if let selectedThoughtID {
                ThoughtView(
                    thoughtID: selectedThoughtID,
                    convexService: convexService,
                    onBack: closeThought
                )
                .transition(.move(edge: .trailing).combined(with: .opacity))
                .zIndex(1)
            }
        }
        .task(id: subscriptionTaskID) {
            model.activate(
                date: dayContext.dateString,
                displayUserID: displayUserID,
                authenticatedUserID: convexService.authenticatedUserID,
                convexService: convexService
            )
        }
        .task {
            while !Task.isCancelled {
                let nextDay = ShelfFormatting.startOfNextDay(after: .now)
                let delay = max(1, nextDay.timeIntervalSinceNow)
                do {
                    try await Task.sleep(for: .seconds(delay))
                } catch {
                    return
                }
                guard scenePhase == .active else { continue }
                refreshDayContext()
            }
        }
        .onChange(of: scenePhase, initial: true) { _, phase in
            guard phase == .active else { return }
            refreshDayContext()
        }
        .onReceive(
            NotificationCenter.default.publisher(
                for: NSNotification.Name.NSSystemTimeZoneDidChange
            )
        ) { _ in
            ShelfFormatting.invalidateEnvironmentCache()
            refreshDayContext()
        }
        .onChange(of: isVisible, initial: true) { _, isVisible in
            guard isVisible else { return }
            if !hasBeenVisible {
                hasBeenVisible = true
            }
            refreshDayContext()
        }
        .sheet(isPresented: $settingsArePresented) {
            SettingsView(
                authService: authService,
                convexService: convexService
            )
            .presentationBackground(Stillness.page)
            .presentationDragIndicator(.visible)
        }
    }

    private func refreshDayContext() {
        let updated = ShelfFormatting.dayContext()
        if updated != dayContext {
            dayContext = updated
        }
        model.updateDayContext(updated)
    }

    /// The fade's height above the New thought band: short, so no whole
    /// row at rest sits ghosted in it.
    private static let bandFade: CGFloat = 28

    // A quiet surface pill on the thumb side, in its own opaque band below
    // the list: rows end at the band's edge, never under the pill.
    private var catchThoughtAffordance: some View {
        Button {
            onCatchThought()
        } label: {
            HStack(spacing: 8) {
                EmberIcon(.pencilSimpleLine, size: 16)
                Text("New thought")
            }
        }
        .buttonStyle(PillButtonStyle(
            kind: .neutral,
            height: 44,
            horizontalPadding: 20,
            edge: Stillness.floatEdge,
            shadowColor: Stillness.floatLift,
            shadowRadius: 6,
            shadowY: 2
        ))
        .padding(.bottom, 12)
        .padding(.trailing, StillnessSpacing.gutter)
        // On the thumb side, so it sits beside the list rather than on it.
        .frame(maxWidth: .infinity, alignment: .trailing)
        .background {
            Stillness.page
                .ignoresSafeArea(edges: .bottom)
                // A rising fade above the band: a row passing beneath thins
                // out gradually rather than being sliced at the band's edge.
                .overlay(alignment: .top) {
                    LinearGradient(
                        stops: [
                            .init(color: Stillness.page.opacity(0), location: 0),
                            .init(color: Stillness.page.opacity(0.45), location: 0.5),
                            // Solid only at the band's edge.
                            .init(color: Stillness.page, location: 1),
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                    .frame(height: Self.bandFade)
                    .offset(y: -Self.bandFade)
                }
                .allowsHitTesting(false)
        }
        .accessibilityLabel("New thought")
    }

    private func sectionHeader(_ section: ShelfSection) -> some View {
        HStack(spacing: 8) {
            Text(section.group.label)
                .font(StillnessType.groupLabel)
                .foregroundStyle(Stillness.chromeText)
        }
        .padding(.horizontal, 16)
        // Closer to its own rows than to the group before.
        .padding(.top, 28)
        .padding(.bottom, 4.5)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    // Today's returned thought, held apart above the groups on a tint.
    private func backToday(_ thought: ConvexService.CollectionThought) -> some View {
        Button {
            open(thought)
        } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        EmberIcon(.arrowBendUpLeft, size: 14)
                        Text("Back today")
                            .font(.geist(12.5, .medium, relativeTo: .footnote))
                    }
                    .foregroundStyle(Stillness.nowInk)

                    WordTruncatedText(
                        text: thought.preview,
                        face: StillnessType.bodyFace,
                        lineSpacing: StillnessType.bodyLineSpacing,
                        measuredWidth: backTodayTextWidth
                    )
                    .foregroundStyle(Stillness.ink)
                    .multilineTextAlignment(.leading)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                EmberIcon(.caretRight, size: 13)
                    .foregroundStyle(Stillness.nowInk.opacity(0.7))
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .buttonStyle(BackTodayButtonStyle {
            convexService.prewarmThought(id: thought.id)
        })
        .accessibilityLabel("Returned today: \(thought.preview)")
    }

    private func thoughtRow(_ item: ShelfRowItem) -> some View {
        Button {
            open(item.thought)
        } label: {
            ShelfRowLabel(
                thought: item.thought,
                age: item.age,
                measuredWidth: rowTextWidth
            )
        }
        .buttonStyle(RowButtonStyle {
            convexService.prewarmThought(id: item.thought.id)
        })
        .accessibilityLabel("\(item.thought.preview), \(item.age)")
    }

    private func open(_ thought: ConvexService.CollectionThought) {
        convexService.prewarmThought(id: thought.id)
        withAnimation(.easeInOut(duration: 0.28)) {
            selectedThoughtID = thought.id
        }
    }

    private var displayUserID: String? {
        authService.captureOwnerID
            ?? authService.rememberedUserID
            ?? convexService.authenticatedUserID
    }

    private var subscriptionTaskID: String {
        [
            displayUserID ?? "",
            convexService.authenticatedUserID ?? "",
            dayContext.dateString,
        ].joined(separator: "|")
    }

    private func closeThought() {
        withAnimation(.easeInOut(duration: 0.24)) {
            selectedThoughtID = nil
        }
    }
}

/// A shelf row: the thought on up to two lines, its age in one column.
private struct ShelfRowLabel: View {
    /// How far Geist's descenders reach below the baseline (0.15em of the
    /// 16pt row font), scaled with it.
    @ScaledMetric(relativeTo: .body) private var descenderDepth: CGFloat = 2.4
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var observedLastLineDescends = true

    let thought: ConvexService.CollectionThought
    let age: String
    let measuredWidth: CGFloat?

    private var precomputedMeasurement: WordFit.Measurement? {
        guard let measuredWidth, measuredWidth > 0 else { return nil }
        return WordFit.measureResult(
            for: thought.preview,
            width: measuredWidth,
            font: StillnessType.rowFace.uiFont(at: dynamicTypeSize),
            lineSpacing: 3,
            lineLimit: 2
        )
    }

    var body: some View {
        let measurement = precomputedMeasurement
        let lastLineDescends = measurement?.lastLineDescends ?? observedLastLineDescends

        HStack(alignment: .firstTextBaseline, spacing: 20) {
            WordTruncatedText(
                text: thought.preview,
                face: StillnessType.rowFace,
                lineSpacing: 3,
                measuredWidth: measuredWidth,
                precomputed: measurement,
                onLastLineDescends: measurement == nil
                    ? { observedLastLineDescends = $0 }
                    : nil
            )
            .foregroundStyle(Stillness.ink)

            HStack(alignment: .firstTextBaseline, spacing: 4) {
                if thought.heldAt != nil {
                    // A quiet mark beside the date, never heavier than it.
                    EmberIcon(.bookmarkSimpleFill, size: 10)
                        .foregroundStyle(Stillness.faint)
                }
                Text(age)
                    .font(StillnessType.caption)
                    .monospacedDigit()
                    .foregroundStyle(Stillness.chromeLabel)
                    .lineLimit(1)
            }
            // One date column, so every thought wraps at the same edge.
            .frame(minWidth: 72, alignment: .trailing)
        }
        .padding(.horizontal, 16)
        // Geist's line box carries more room above the capitals than below
        // the descenders; this evens the ink, so a divider sits as far under
        // the last line's lowest ink as above the next row's capitals. A
        // last line with nothing below the baseline ("tide tables") ends
        // higher, so the divider comes up by the descenders' depth.
        .padding(.top, 11.5)
        .padding(.bottom, lastLineDescends ? 13.5 : 13.5 - descenderDepth)
    }
}

/// Today's returned thought: a light wash of the accent with a faint edge,
/// deepening while pressed.
private struct BackTodayButtonStyle: ButtonStyle {
    let onPress: () -> Void

    func makeBody(configuration: Configuration) -> some View {
        let shape = RoundedRectangle(cornerRadius: StillnessSpacing.surfaceRadius, style: .continuous)
        configuration.label
            .background(configuration.isPressed ? Stillness.nowTint : Stillness.nowWash, in: shape)
            .overlay { shape.strokeBorder(Stillness.nowWashEdge, lineWidth: 1) }
            .contentShape(shape)
            .onChange(of: configuration.isPressed) { _, isPressed in
                if isPressed { onPress() }
            }
    }
}
