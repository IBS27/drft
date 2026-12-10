import ClerkKit
import Observation
import SwiftUI

/// Isolated drag offset state so 120Hz pull-down frames move the Capture
/// overlay without invalidating `RootView`, `ShelfView`, or `CaptureView`.
@MainActor
@Observable
private final class CaptureDragState {
    var offset: CGFloat = 0
    var isDragging: Bool { offset > 0 }
}

struct RootView: View {
    @Environment(Clerk.self) private var clerk
    @Environment(\.scenePhase) private var scenePhase
    let authService: AuthService
    let convexService: ConvexService
    let captureQueue: CaptureQueue
    let captureFocusRequest: Int
    @State private var hasEnteredCapture = false
    @State private var cameFromBackground = false
    @State private var captureIsPresented = true
    @State private var captureDrag = CaptureDragState()
    @State private var captureIsIdle = false
    @State private var timeZoneID = TimeZone.current.identifier
    @State private var lastSyncedSettings: SettingsSyncSnapshot?
    @State private var fullScreenHeight: CGFloat = 1_000

    var body: some View {
        Group {
            if !clerk.isLoaded {
                if authService.rememberedUserID != nil && !authService.didExplicitlySignOut {
                    captureAndShelf
                } else {
                    Stillness.page.ignoresSafeArea()
                }
            } else if authService.isSignedIn || (hasEnteredCapture && !authService.didExplicitlySignOut) {
                captureAndShelf
            } else {
                SignInView()
            }
        }
        .onChange(of: clerk.isLoaded) { _, _ in
            authService.load()
        }
        .onChange(of: authService.isSignedIn, initial: true) { _, isSignedIn in
            guard isSignedIn else { return }
            hasEnteredCapture = true
            presentCapture()
        }
        .onChange(of: authService.didExplicitlySignOut) { _, didSignOut in
            if didSignOut {
                hasEnteredCapture = false
                convexService.clearLocalCaches()
            } else {
                // A failed sign-out (or a fresh sign-in) keeps the session live;
                // caching must not stay suspended for the rest of the process.
                convexService.resumeLocalCaching()
            }
        }
        .onChange(of: authService.deletedAccountID) { _, userID in
            guard let userID else { return }
            Task {
                await captureQueue.discardItems(ownerID: userID)
            }
        }
        .onChange(of: convexService.authenticatedUserID, initial: true) { _, userID in
            // Items are enqueued under Clerk's user.id but flushed by matching
            // the Convex JWT's sub claim. The default Clerk `convex` template
            // makes these equal; if the template ever diverges, captures
            // strand on disk while the UI keeps confirming — fail loudly.
            if let userID, let ownerID = authService.captureOwnerID, userID != ownerID {
                assertionFailure(
                    "Convex JWT sub (\(userID)) != Clerk user id (\(ownerID)); queued captures will never flush"
                )
            }
            captureQueue.updateAuthenticatedUserID(userID)
        }
        // Keep the server's timezone in step with the device, as the web
        // does on every load: on sign-in, on each return to the app, and
        // when the system timezone changes while it's open.
        .task(id: SettingsSyncKey(
            userID: convexService.authenticatedUserID,
            isActive: scenePhase == .active,
            timeZoneID: timeZoneID,
            email: authService.email
        )) {
            guard let userID = convexService.authenticatedUserID, scenePhase == .active else { return }
            let snapshot = SettingsSyncSnapshot(
                userID: userID,
                timeZoneID: timeZoneID,
                email: authService.email
            )
            guard snapshot != lastSyncedSettings else { return }
            do {
                try await convexService.ensureSettings(
                    timezone: timeZoneID,
                    email: authService.email
                )
                lastSyncedSettings = snapshot
            } catch {
                // Retry on the next active transition or sign-in.
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .NSSystemTimeZoneDidChange)) { _ in
            refreshTimeZone()
        }
        .onChange(of: captureFocusRequest) {
            presentCapture()
        }
        // Re-entering the app lands on capture ("the shelf is never the
        // resume state"), but only a true return from background counts:
        // resume passes through .inactive, and notification-shade or
        // Control Center blips visit .inactive without ever leaving, so
        // the flag — not any single phase transition — decides.
        .onChange(of: scenePhase) { _, phase in
            if phase == .background {
                cameFromBackground = true
            } else if phase == .active {
                refreshTimeZone()
                if cameFromBackground {
                    cameFromBackground = false
                    presentCapture()
                }
            }
        }
    }

    private var captureAndShelf: some View {
        ZStack {
            ShelfVisibilityHost(
                captureIsPresented: captureIsPresented,
                captureDrag: captureDrag,
                authService: authService,
                convexService: convexService,
                onCatchThought: presentCapture
            )

            CaptureDragHost(
                captureIsPresented: captureIsPresented,
                offscreenOffset: fullScreenHeight + 24,
                captureDrag: captureDrag
            ) {
                CaptureView(
                    captureQueue: captureQueue,
                    authService: authService,
                    convexService: convexService,
                    focusRequest: captureFocusRequest,
                    isPresented: captureIsPresented && !asksAboutConnections,
                    onShelfDragChanged: updateCaptureDrag,
                    onRevealShelf: revealShelf,
                    onIdleChanged: { captureIsIdle = $0 }
                )
            }
            .allowsHitTesting(captureIsPresented)
            .zIndex(1)

            if asksAboutConnections {
                ConnectionsConsentView(convexService: convexService)
                    .transition(.opacity)
                    .zIndex(2)
            }
        }
        .animation(.easeInOut(duration: 0.3), value: asksAboutConnections)
        .clipped()
        .background {
            Stillness.page
                .ignoresSafeArea()
                .onGeometryChange(for: CGFloat.self, of: \.size.height) { height in
                    if height > 0, abs(height - fullScreenHeight) > 0.5 {
                        fullScreenHeight = height
                    }
                }
        }
    }

    // Asked once the server confirms it never has been, and only over idle
    // capture — never mid-thought, and never while the answer is unknown.
    // Hiding capture behind it drops the keyboard; deciding brings it back.
    private var asksAboutConnections: Bool {
        authService.isSignedIn
            && convexService.consent == .undecided
            && captureIsPresented
            && captureIsIdle
    }

    private func updateCaptureDrag(_ offset: CGFloat) {
        if offset == 0 {
            guard captureDrag.offset != 0 else { return }
            withAnimation(.spring(response: 0.3, dampingFraction: 0.9)) {
                captureDrag.offset = 0
            }
        } else {
            captureDrag.offset = offset
        }
    }

    private func refreshTimeZone() {
        // The system timezone is cached per process; drop it so a change
        // made while drft was suspended is read fresh.
        NSTimeZone.resetSystemTimeZone()
        ShelfFormatting.invalidateEnvironmentCache()
        let currentID = TimeZone.current.identifier
        if timeZoneID != currentID {
            timeZoneID = currentID
        }
    }

    private func revealShelf() {
        withAnimation(.easeInOut(duration: 0.34)) {
            captureIsPresented = false
            captureDrag.offset = 0
        }
    }

    private func presentCapture() {
        captureDrag.offset = 0
        withAnimation(.spring(response: 0.42, dampingFraction: 0.9)) {
            captureIsPresented = true
        }
    }
}

/// Reads only the boolean `isDragging` edge so `ShelfView` is toggled once on
/// drag start/end rather than on every 120Hz frame.
private struct ShelfVisibilityHost: View {
    let captureIsPresented: Bool
    let captureDrag: CaptureDragState
    let authService: AuthService
    let convexService: ConvexService
    let onCatchThought: () -> Void

    var body: some View {
        ShelfView(
            authService: authService,
            convexService: convexService,
            isVisible: !captureIsPresented || captureDrag.isDragging,
            onCatchThought: onCatchThought
        )
    }
}

/// Applies the live vertical offset to an already-built `CaptureView` so
/// dragging updates only the layer transform without re-evaluating `CaptureView.body`.
private struct CaptureDragHost<Content: View>: View {
    let captureIsPresented: Bool
    let offscreenOffset: CGFloat
    let captureDrag: CaptureDragState
    let content: Content

    init(
        captureIsPresented: Bool,
        offscreenOffset: CGFloat,
        captureDrag: CaptureDragState,
        @ViewBuilder content: () -> Content
    ) {
        self.captureIsPresented = captureIsPresented
        self.offscreenOffset = offscreenOffset
        self.captureDrag = captureDrag
        self.content = content()
    }

    var body: some View {
        content
            .offset(y: captureIsPresented ? captureDrag.offset : offscreenOffset)
    }
}

private struct SettingsSyncKey: Equatable {
    let userID: String?
    let isActive: Bool
    let timeZoneID: String
    let email: String?
}

private struct SettingsSyncSnapshot: Equatable {
    let userID: String
    let timeZoneID: String
    let email: String?
}
