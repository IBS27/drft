import SwiftUI

/// The Phosphor icons the web app uses, bundled as template vectors in
/// Assets.xcassets/Phosphor (regular weight unless named `-fill`).
enum PhosphorIcon: String {
    case arrowBendUpLeft = "ph-arrow-bend-up-left"
    case arrowLeft = "ph-arrow-left"
    case arrowUpRight = "ph-arrow-up-right"
    case bookmarkSimpleFill = "ph-bookmark-simple-fill"
    case caretDown = "ph-caret-down"
    case caretRight = "ph-caret-right"
    case envelopeSimple = "ph-envelope-simple"
    case gearSix = "ph-gear-six"
    case githubLogoFill = "ph-github-logo-fill"
    case googleLogoFill = "ph-google-logo-fill"
    case graph = "ph-graph"
    case moon = "ph-moon"
    case pencilSimpleLine = "ph-pencil-simple-line"
    case plus = "ph-plus"
    case signOut = "ph-sign-out"
    case waveform = "ph-waveform"
    case x = "ph-x"
}

struct EmberIcon: View {
    @ScaledMetric private var scaledSize: CGFloat

    let icon: PhosphorIcon
    private let baseSize: CGFloat

    init(_ icon: PhosphorIcon, size: CGFloat = 16) {
        self.icon = icon
        baseSize = size
        _scaledSize = ScaledMetric(wrappedValue: size, relativeTo: .body)
    }

    // Icons grow with text, but stop short of spilling out of the fixed
    // header and button frames at accessibility sizes. Rounded to 0.5pt so
    // vector icons snap cleanly to display pixels.
    private var size: CGFloat {
        (min(scaledSize, baseSize * 1.5) * 2).rounded() / 2
    }

    var body: some View {
        Image(icon.rawValue)
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

/// An icon centred on the capitals of a caption line (Geist's cap height is
/// 0.71em), carrying that line's baseline: it lines up with the first line
/// of the text beside it at any type size.
struct CaptionLineIcon: View {
    @ScaledMetric(relativeTo: .footnote) private var halfCapHeight: CGFloat = 13 * 0.71 / 2

    let icon: PhosphorIcon
    var size: CGFloat = 12

    var body: some View {
        let offset = halfCapHeight
        EmberIcon(icon, size: size)
            .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + offset }
            .alignmentGuide(.lastTextBaseline) { $0[VerticalAlignment.center] + offset }
    }
}

/// A count, or a few words about one: a quiet fact, never the accent.
struct Badge: View {
    enum Size {
        case small
        case medium
    }

    let text: String
    var size: Size = .small

    var body: some View {
        Text(text)
            .font(size == .medium ? StillnessType.badgeLarge : StillnessType.badge)
            .monospacedDigit()
            .foregroundStyle(Stillness.chromeLabel)
            .lineLimit(1)
            .padding(.horizontal, size == .medium ? 11 : 7)
            .frame(minHeight: size == .medium ? 26 : 18)
            .background(Stillness.hairline.opacity(0.7), in: Capsule())
    }
}

/// A small fact gathered around a thought: where it has been.
struct Chip<Label: View>: View {
    enum Kind {
        /// "Now": returned today.
        case now
        /// Quiet: set down.
        case quiet
    }

    let kind: Kind
    @ViewBuilder let label: () -> Label

    var body: some View {
        HStack(spacing: 6) {
            label()
        }
        .font(StillnessType.captionEmphasis)
        .foregroundStyle(kind == .now ? Stillness.nowInk : Stillness.chromeText)
        .padding(.horizontal, 12)
        .frame(minHeight: 28)
        .background(kind == .now ? Stillness.nowTint : Stillness.surface, in: Capsule())
        .overlay {
            if kind == .quiet {
                Capsule().strokeBorder(Stillness.hairline, lineWidth: 1)
            }
        }
    }
}

/// Every button in the room is a pill: solid vermilion for the one action
/// that matters, an outlined vermilion for resting, and quiet ones beside.
struct PillButtonStyle: ButtonStyle {
    enum Kind {
        case primary
        /// Solid ink: a standing action that isn't "now" (New thought).
        case ink
        case outline
        case neutral
        /// A neutral pill as a line only, no fill (Speak beside an empty Keep).
        case line
        case quiet
    }

    @Environment(\.isEnabled) private var isEnabled

    let kind: Kind
    var height: CGFloat = 44
    var horizontalPadding: CGFloat = 18
    /// The resting outline of neutral pills and a waiting primary.
    var edge: Color = Stillness.hairline
    /// Optional explicit shadow painted on the concrete Capsule fill so
    /// CoreAnimation uses an analytical shadow path with zero offscreen pass.
    var shadowColor: Color? = nil
    var shadowRadius: CGFloat = 5
    var shadowY: CGFloat = 3

    func makeBody(configuration: Configuration) -> some View {
        let isPressed = configuration.isPressed
        let resolvedShadowColor: Color = {
            if let shadowColor { return shadowColor }
            return (kind == .primary || kind == .ink) && isEnabled ? Stillness.shadow : .clear
        }()

        // Sized by its solid label, so a resting primary in the lighter
        // weight keeps its width when it lights up.
        ZStack {
            if kind == .primary {
                configuration.label.font(StillnessType.primaryButton).hidden()
            }
            configuration.label.font(font)
        }
            .lineLimit(1)
            .foregroundStyle(foreground)
            .padding(.horizontal, horizontalPadding)
            .frame(minHeight: height)
            .background {
                Capsule()
                    .fill(fill(isPressed: isPressed))
                    .shadow(color: resolvedShadowColor, radius: shadowRadius, y: shadowY)
            }
            .overlay {
                switch kind {
                case .outline:
                    Capsule().strokeBorder(Stillness.nowEdge, lineWidth: 1.5)
                case .neutral, .line:
                    Capsule().strokeBorder(
                        isPressed ? Stillness.nowEdge : edge,
                        lineWidth: 1
                    )
                case .ink:
                    Capsule().strokeBorder(Stillness.hairline, lineWidth: 1)
                case .primary:
                    // Waiting for words: an outline, not a grey slab.
                    if !isEnabled { Capsule().strokeBorder(edge, lineWidth: 1) }
                case .quiet:
                    EmptyView()
                }
            }
            .contentShape(Capsule())
            .scaleEffect(isPressed ? 0.98 : 1)
            // A primary action waiting for words reads as quiet, not broken.
            .opacity(isEnabled || kind == .primary ? 1 : 0.35)
            .animation(.easeOut(duration: 0.15), value: isPressed)
            .animation(.easeOut(duration: 0.15), value: isEnabled)
    }

    private var font: Font {
        switch kind {
        // Waiting for words, a primary rests in muted medium, so the turn to
        // solid vermilion lands as a change of weight as well as colour.
        case .primary: isEnabled ? StillnessType.primaryButton : StillnessType.primaryButtonResting
        case .ink: StillnessType.primaryButton
        case .outline, .neutral, .line, .quiet: StillnessType.control
        }
    }

    private var foreground: Color {
        switch kind {
        case .primary: isEnabled ? Stillness.onNow : Stillness.muted
        case .ink: Stillness.onInkPill
        case .outline: Stillness.nowInk
        case .neutral, .line, .quiet: Stillness.chromeText
        }
    }

    private func fill(isPressed: Bool) -> Color {
        switch kind {
        case .primary: isEnabled ? Stillness.now : .clear
        case .ink: Stillness.inkPill
        case .neutral: isPressed ? Stillness.nowTint : Stillness.surface
        case .outline, .line, .quiet: isPressed ? Stillness.nowTint : .clear
        }
    }
}

/// A round icon control in page chrome: back, settings.
struct IconButtonStyle: ButtonStyle {
    var diameter: CGFloat = 40
    /// A standing circle on the surface, like a system sheet's close button.
    var filled = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(configuration.isPressed ? Stillness.ink : Stillness.chromeText)
            .frame(width: max(diameter, 44), height: max(diameter, 44))
            .background {
                Circle()
                    .fill(configuration.isPressed ? Stillness.nowTint : (filled ? Stillness.surface : .clear))
                    .overlay {
                        if filled {
                            Circle().strokeBorder(Stillness.hairline, lineWidth: 1)
                        }
                    }
                    .frame(width: diameter, height: diameter)
            }
            .contentShape(Circle())
    }
}

/// A row in a list that tints when pressed, the touch reading of the web's
/// hover.
struct RowButtonStyle: ButtonStyle {
    var background: Color = .clear
    var pressedBackground: Color = Stillness.nowTint
    /// Runs on touch-down, e.g. to prefetch what the row opens. Read from the
    /// press state rather than a zero-length long press, which would keep a
    /// drag that starts on the row from scrolling its list.
    var onPress: (() -> Void)? = nil

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                configuration.isPressed ? pressedBackground : background,
                in: RoundedRectangle(cornerRadius: StillnessSpacing.cardRadius, style: .continuous)
            )
            .contentShape(RoundedRectangle(cornerRadius: StillnessSpacing.cardRadius, style: .continuous))
            .onChange(of: configuration.isPressed) { _, isPressed in
                if isPressed { onPress?() }
            }
    }
}

extension View {
    /// A quiet surface grouping rows: settings, the connections prompt.
    func emberSurface() -> some View {
        background(Stillness.surface)
        .clipShape(RoundedRectangle(cornerRadius: StillnessSpacing.surfaceRadius, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: StillnessSpacing.surfaceRadius, style: .continuous)
                .strokeBorder(Stillness.hairline, lineWidth: 1)
        }
    }
}

/// The top of capture and the shelf: the wordmark on the left, settings on
/// the right. Both open settings; the wordmark keeps the tap it always had.
struct HomeHeader: View {
    var count: Int?
    /// Capture's way down to the shelf (the visible half of the pull-down
    /// gesture), beside settings.
    var onShowShelf: (() -> Void)?
    let onOpenSettings: () -> Void

    var body: some View {
        HStack(spacing: 2) {
            Button(action: onOpenSettings) {
                Wordmark()
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            // The gear says the same thing to VoiceOver; one is enough.
            .accessibilityHidden(true)

            Spacer()

            if let onShowShelf {
                Button(action: onShowShelf) {
                    Text("Thoughts")
                        .font(StillnessType.control)
                        .foregroundStyle(Stillness.chromeText)
                        .padding(.horizontal, 14)
                        .frame(height: StillnessSpacing.headerControl)
                        .background(Stillness.surface, in: Capsule())
                        .overlay { Capsule().strokeBorder(Stillness.hairline, lineWidth: 1) }
                        .frame(minHeight: 44)
                        .padding(.trailing, 6)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Show thoughts")
            }

            if let count, count > 0 {
                Badge(text: "\(count) \(count == 1 ? "thought" : "thoughts")", size: .medium)
                    .padding(.trailing, 4)
            }

            Button(action: onOpenSettings) {
                EmberIcon(.gearSix, size: 17)
                    .foregroundStyle(Stillness.chromeText)
                    .frame(width: StillnessSpacing.headerControl, height: StillnessSpacing.headerControl)
                    .background(Stillness.surface, in: Circle())
                    .overlay { Circle().strokeBorder(Stillness.hairline, lineWidth: 1) }
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Settings")
        }
        // The circle's edge, not its 44pt tap frame, sits on the gutter.
        .padding(.leading, StillnessSpacing.gutter)
        .padding(.trailing, StillnessSpacing.gutter - (44 - StillnessSpacing.headerControl) / 2)
        .frame(height: 56)
    }
}
