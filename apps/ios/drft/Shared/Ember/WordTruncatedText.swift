import CoreText
import SwiftUI
import UIKit

/// Text held to a few lines that, when it runs long, ends on a whole word
/// and an ellipsis ("…plan tomorrow…"), never mid-word. It takes the full
/// width it is offered and sets its own font and line spacing, because the
/// cut is measured in that same face (`WordFit`).
///
/// When `measuredWidth` is provided by the enclosing container (e.g. `ShelfView`),
/// the exact truncation and last-line descender info are known on Pass 1 with
/// zero double-render layout bounce and zero `Text.LayoutKey` preference overhead.
struct WordTruncatedText: View {
    let text: String
    let face: GeistFace
    var lineSpacing: CGFloat = 0
    var lineLimit = 2
    /// Known text width when the parent has already measured the list column.
    var measuredWidth: CGFloat? = nil
    /// Precomputed measurement from the parent (avoids measuring twice per row).
    var precomputed: WordFit.Measurement? = nil
    /// Legacy callback for callers that don't read `WordFit` directly.
    var onLastLineDescends: ((Bool) -> Void)? = nil

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var observedWidth: CGFloat?

    private var effectiveWidth: CGFloat? {
        if let measuredWidth, measuredWidth > 0 { return measuredWidth }
        if let observedWidth, observedWidth > 0 { return observedWidth }
        return nil
    }

    var body: some View {
        let measurement = precomputed ?? currentMeasurement
        shown(for: measurement)
            .font(face.font)
            .lineSpacing(lineSpacing)
            .frame(maxWidth: .infinity, alignment: .leading)
            .modifier(WidthObserver(needsObservation: precomputed == nil && measuredWidth == nil, width: $observedWidth))
            .onChange(of: measurement?.lastLineDescends, initial: true) { _, descends in
                guard let onLastLineDescends, let descends else { return }
                onLastLineDescends(descends)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(text))
    }

    @ViewBuilder
    private func shown(for measurement: WordFit.Measurement?) -> some View {
        switch measurement?.result {
        case .whole:
            BalancedWrap {
                Text(text)
                    .lineLimit(nil)
                    .fixedSize(horizontal: false, vertical: true)
            }
        case .shortened(let prefix):
            Text(prefix + "…")
                .lineLimit(lineLimit)
                .fixedSize(horizontal: false, vertical: true)
        case .clipped, nil:
            Text(text)
                .lineLimit(lineLimit)
        }
    }

    private var currentMeasurement: WordFit.Measurement? {
        guard let width = effectiveWidth else { return nil }
        return WordFit.measureResult(
            for: text,
            width: width,
            font: face.uiFont(at: dynamicTypeSize),
            lineSpacing: lineSpacing,
            lineLimit: lineLimit
        )
    }

    /// Geist's glyphs that reach below the baseline.
    static let descenderASCII: [Bool] = {
        var table = [Bool](repeating: false, count: 128)
        for u in "gjpqy,;()[]{}/\\|@$_Q".utf16 {
            table[Int(u)] = true
        }
        return table
    }()

    /// Droppable trailing ASCII punctuation/symbols before an ellipsis
    /// (keeps closing marks `)`, `]`, `}`, `"`, `'`).
    static let droppableTailASCII: [Bool] = {
        var table = [Bool](repeating: false, count: 128)
        for b in 0..<128 {
            let scalar = Unicode.Scalar(b)!
            let ch = Character(scalar)
            if ch.isWhitespace || ((ch.isPunctuation || ch.isSymbol) && !keptClosers.contains(ch)) {
                table[b] = true
            }
        }
        return table
    }()

    /// Whether any UTF-16 code unit in `start..<end` of `text` descends.
    static func rangeDescends(_ text: String, utf16Start: Int, utf16End: Int) -> Bool {
        let utf16 = text.utf16
        let count = utf16.count
        guard utf16End > utf16Start, utf16Start < count else { return true }
        let clampedEnd = min(count, utf16End)
        var idx = utf16.index(utf16.startIndex, offsetBy: utf16Start)
        let endIdx = utf16.index(utf16.startIndex, offsetBy: clampedEnd)
        while idx < endIdx {
            let unit = utf16[idx]
            if unit > 0x7F {
                if unit == 0x2026 {
                    idx = utf16.index(after: idx)
                    continue
                }
                return true
            }
            if descenderASCII[Int(unit)] {
                return true
            }
            idx = utf16.index(after: idx)
        }
        return false
    }

    /// Short words that read as unfinished right before an ellipsis.
    static let joiningWords: Set<String> = [
        "a", "an", "the", "and", "or", "but", "nor", "so", "yet", "of", "to",
        "in", "on", "at", "by", "for", "from", "with", "as", "into", "than",
        "that", "if", "&",
    ]

    /// Fast O(1) check whether ASCII byte slice `buf[start..<end]` is a joining word.
    @inline(__always)
    static func isASCIIJoiningWord(_ buf: UnsafeBufferPointer<UInt8>, start: Int, end: Int) -> Bool {
        let len = end - start
        if len == 0 || len > 4 { return false }
        @inline(__always)
        func lower(_ b: UInt8) -> UInt8 {
            (b >= 65 && b <= 90) ? (b &+ 32) : b
        }
        switch len {
        case 1:
            let c0 = lower(buf[start])
            return c0 == 97 /* a */ || c0 == 38 /* & */
        case 2:
            let c0 = lower(buf[start])
            let c1 = lower(buf[start + 1])
            let pair = (UInt16(c0) << 8) | UInt16(c1)
            switch pair {
            case 0x616E /* an */, 0x6F72 /* or */, 0x736F /* so */,
                 0x6F66 /* of */, 0x746F /* to */, 0x696E /* in */,
                 0x6F6E /* on */, 0x6174 /* at */, 0x6279 /* by */,
                 0x6173 /* as */, 0x6966 /* if */:
                return true
            default:
                return false
            }
        case 3:
            let c0 = lower(buf[start])
            let c1 = lower(buf[start + 1])
            let c2 = lower(buf[start + 2])
            let tri = (UInt32(c0) << 16) | (UInt32(c1) << 8) | UInt32(c2)
            switch tri {
            case 0x746865 /* the */, 0x616E64 /* and */, 0x627574 /* but */,
                 0x6E6F72 /* nor */, 0x796574 /* yet */, 0x666F72 /* for */:
                return true
            default:
                return false
            }
        case 4:
            let c0 = lower(buf[start])
            let c1 = lower(buf[start + 1])
            let c2 = lower(buf[start + 2])
            let c3 = lower(buf[start + 3])
            let quad = (UInt32(c0) << 24) | (UInt32(c1) << 16) | (UInt32(c2) << 8) | UInt32(c3)
            switch quad {
            case 0x66726F6D /* from */, 0x77697468 /* with */,
                 0x696E746F /* into */, 0x7468616E /* than */,
                 0x74686174 /* that */:
                return true
            default:
                return false
            }
        default:
            return false
        }
    }

    /// Closing marks stay; everything else that would sit before the
    /// ellipsis (commas, dashes, opening quotes) goes.
    private static let keptClosers: Set<Character> = [")", "]", "}", "”", "’", "\"", "'"]

    /// Every whole-word prefix of `text` ending before `limit`, longest
    /// first, each with its trailing punctuation and dangling joining words
    /// dropped.
    static func shortenings(of text: String, before limit: String.Index? = nil) -> [String] {
        var results: [String] = []
        var seen: Set<String> = []
        var index = limit ?? text.endIndex

        while let wordEnd = previousWordEnd(in: text, before: index) {
            index = wordEnd
            let prefix = tidy(text[..<wordEnd])
            if !prefix.isEmpty, seen.insert(prefix).inserted {
                results.append(prefix)
            }
        }

        return results
    }

    /// The end of the last word that finishes strictly before `limit`:
    /// a non-space character followed by whitespace.
    static func previousWordEnd(in text: String, before limit: String.Index) -> String.Index? {
        var index = limit
        while index > text.startIndex, !text[text.index(before: index)].isWhitespace {
            index = text.index(before: index)
        }
        while index > text.startIndex, text[text.index(before: index)].isWhitespace {
            index = text.index(before: index)
        }
        return index > text.startIndex ? index : nil
    }

    static func tidy(_ prefix: Substring) -> String {
        var result = trimmingTail(prefix)
        while let gap = result.lastIndex(where: \.isWhitespace),
              joiningWords.contains(result[result.index(after: gap)...].lowercased()) {
            result = trimmingTail(result[..<gap])
        }
        return result
    }

    private static func trimmingTail(_ text: Substring) -> String {
        var end = text.endIndex
        while end > text.startIndex {
            let character = text[text.index(before: end)]
            let isDroppable = character.isWhitespace
                || ((character.isPunctuation || character.isSymbol) && !keptClosers.contains(character))
            guard isDroppable else { break }
            end = text.index(before: end)
        }
        return String(text[..<end])
    }
}

private struct WidthObserver: ViewModifier {
    let needsObservation: Bool
    @Binding var width: CGFloat?

    func body(content: Content) -> some View {
        if needsObservation {
            content.onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
        } else {
            content
        }
    }
}

/// Finds what a `WordTruncatedText` shows, once per text, width and font.
///
/// Fast path: per-`UIFont` precomputed ASCII glyph advance table + single-pass
/// UTF-8 word wrapper (~300ns/row, zero CoreText/Foundation allocations),
/// automatically deferring to CoreText `CTTypesetterSuggestLineBreak` for
/// non-ASCII/multiline text or razor-thin line boundaries within ±2.5pt.
///
/// Warm cache: flat 2,048-slot open-addressed table keyed by fast sampled UTF-8
/// hash + exact Swift `String` equality (O(1) pointer check on repeat renders).
@MainActor
enum WordFit {
    enum Result: Equatable {
        /// The text fits as it is.
        case whole
        /// The longest whole-word prefix that fits with an ellipsis after it.
        case shortened(String)
        /// No word boundary fits; the system clips it.
        case clipped
    }

    struct Measurement: Equatable {
        let result: Result
        let lastLineDescends: Bool
    }

    private struct FontMetrics {
        let cfAttrs: CFDictionary
        let advances: ContiguousArray<Double> // 128 ASCII code points
        let ellipsisWidth: Double
        let spaceWidth: Double
    }

    private struct CacheSlot {
        var bucketKey: UInt64 = 0
        var hash: UInt64 = 0
        var text: String = ""
        var measurement: Measurement = Measurement(result: .whole, lastLineDescends: true)
        var occupied: Bool = false
    }

    private static let tableSize = 2_048
    private static let tableMask = 2_047
    private static var table = ContiguousArray<CacheSlot>(repeating: CacheSlot(), count: 2_048)
    private static var tableCount = 0

    private static var metricsByFontID: [UInt: FontMetrics] = [:]
    private static var lastFontID: UInt = 0
    private static var lastMetrics: FontMetrics?

    // Asymmetric safety band (points) around the line edge: kerning almost
    // always tightens advances (sum - ctWidth in [-0.2, +1.5]), so a word with
    // sum <= width - 0.5 always fits and sum > width + 1.8 always wraps.
    private static let fitMargin: Double = 0.5
    private static let wrapMargin: Double = 1.8

    @inline(__always)
    private static func metrics(for font: UIFont) -> FontMetrics {
        let fid = UInt(bitPattern: ObjectIdentifier(font))
        if fid == lastFontID, let cached = lastMetrics {
            return cached
        }
        if let existing = metricsByFontID[fid] {
            lastFontID = fid
            lastMetrics = existing
            return existing
        }

        let ctFont = font as CTFont
        let cfAttrs = [kCTFontAttributeName as NSAttributedString.Key: ctFont] as CFDictionary

        var chars = [UniChar](repeating: 0, count: 129)
        for i in 0..<128 { chars[i] = UniChar(i) }
        chars[128] = 0x2026 // "…"

        var glyphs = [CGGlyph](repeating: 0, count: 129)
        CTFontGetGlyphsForCharacters(ctFont, &chars, &glyphs, 129)

        var cgAdvances = [CGSize](repeating: .zero, count: 129)
        CTFontGetAdvancesForGlyphs(ctFont, .horizontal, &glyphs, &cgAdvances, 129)

        var advances = ContiguousArray<Double>(repeating: 0, count: 128)
        for i in 0..<128 {
            advances[i] = Double(cgAdvances[i].width)
        }
        let m = FontMetrics(
            cfAttrs: cfAttrs,
            advances: advances,
            ellipsisWidth: Double(cgAdvances[128].width),
            spaceWidth: advances[32]
        )
        metricsByFontID[fid] = m
        lastFontID = fid
        lastMetrics = m
        return m
    }

    @inline(__always)
    private static func fastStringHash(_ text: String, bucketKey: UInt64) -> UInt64 {
        let h: UInt64 = bucketKey &* 0x9E37_79B9_7F4A_7C15
        if let sampled = text.utf8.withContiguousStorageIfAvailable({ buf -> UInt64 in
            let n = buf.count
            var acc = h ^ UInt64(n)
            if n == 0 { return acc }
            let head = min(n, 4)
            for i in 0..<head {
                acc = (acc ^ UInt64(buf[i])) &* 0x1000_0000_01B3
            }
            if n > 4 {
                let tailStart = max(head, n - 4)
                for i in tailStart..<n {
                    acc = (acc ^ UInt64(buf[i])) &* 0x1000_0000_01B3
                }
            }
            return acc ^ (acc >> 33)
        }) {
            return sampled
        }
        var hasher = Hasher()
        hasher.combine(bucketKey)
        hasher.combine(text)
        return UInt64(bitPattern: Int64(hasher.finalize()))
    }

    @inline(__always)
    static func result(
        for text: String,
        width: CGFloat,
        font: UIFont,
        lineSpacing: CGFloat,
        lineLimit: Int
    ) -> Result {
        measureResult(
            for: text,
            width: width,
            font: font,
            lineSpacing: lineSpacing,
            lineLimit: lineLimit
        ).result
    }

    static func measureResult(
        for text: String,
        width: CGFloat,
        font: UIFont,
        lineSpacing: CGFloat,
        lineLimit: Int
    ) -> Measurement {
        let widthHalfPt = Int((width * 2).rounded())
        let fid = UInt(bitPattern: ObjectIdentifier(font))
        let bucketKey = (UInt64(fid) &* 0x517C_C1B7_2722_0A95)
            ^ (UInt64(bitPattern: Int64(widthHalfPt)) << 16)
            ^ UInt64(lineLimit)
        let hash = fastStringHash(text, bucketKey: bucketKey)

        // Open-addressed linear probe via unsafe buffer (zero bounds/exclusivity checks).
        if let hit = table.withUnsafeBufferPointer({ buf -> Measurement? in
            var slotIdx = Int(truncatingIfNeeded: hash) & tableMask
            for _ in 0..<8 {
                if !buf[slotIdx].occupied { return nil }
                if buf[slotIdx].hash == hash
                    && buf[slotIdx].bucketKey == bucketKey
                    && buf[slotIdx].text == text {
                    return buf[slotIdx].measurement
                }
                slotIdx = (slotIdx + 1) & tableMask
            }
            return nil
        }) {
            return hit
        }

        let m = metrics(for: font)
        let exactWidth = Double(widthHalfPt) * 0.5
        let measurement =
            fastMeasureASCII(text, width: exactWidth, metrics: m, lineLimit: lineLimit)
            ?? coreTextMeasure(text, width: exactWidth, font: font, cfAttrs: m.cfAttrs, lineLimit: lineLimit)

        if tableCount >= tableSize / 2 {
            for i in 0..<tableSize {
                table[i].occupied = false
                table[i].text = ""
            }
            tableCount = 0
        }
        var insertIdx = Int(truncatingIfNeeded: hash) & tableMask
        while table[insertIdx].occupied {
            if table[insertIdx].hash == hash && table[insertIdx].bucketKey == bucketKey && table[insertIdx].text == text {
                table[insertIdx].measurement = measurement
                return measurement
            }
            insertIdx = (insertIdx + 1) & tableMask
        }
        table[insertIdx] = CacheSlot(
            bucketKey: bucketKey,
            hash: hash,
            text: text,
            measurement: measurement,
            occupied: true
        )
        tableCount += 1
        return measurement
    }

    /// Pure UTF-8 byte-stream word wrapper for printable ASCII text.
    /// Returns `nil` to fall back to CoreText whenever non-ASCII/control bytes
    /// appear or a line break lands within `kerningMargin` of `width`.
    private static func fastMeasureASCII(
        _ text: String,
        width: Double,
        metrics: FontMetrics,
        lineLimit: Int
    ) -> Measurement? {
        guard lineLimit > 0 else { return nil }
        return text.utf8.withContiguousStorageIfAvailable { buf -> Measurement? in
            let n = buf.count
            if n == 0 {
                return Measurement(result: .whole, lastLineDescends: false)
            }

            let advances = metrics.advances
            let ellipsisW = metrics.ellipsisWidth
            let descTable = WordTruncatedText.descenderASCII
            let dropTable = WordTruncatedText.droppableTailASCII

            // Fast byte-level scan wrapping words onto up to `lineLimit` lines.
            var line = 1
            var lineW = 0.0
            var lineStart = 0
            var i = 0
            var overflowed = false
            var lastWordEndOnLastLine = 0
            var cutByte = n

            while i < n {
                // Consume leading spaces on this token
                let spaceStart = i
                var spacesW = 0.0
                while i < n {
                    let b = buf[i]
                    if b < 0x20 || b >= 0x7F { return nil }
                    if b != 0x20 { break }
                    spacesW += advances[32]
                    i += 1
                }
                if i == n {
                    // Trailing spaces don't cause wrap in CoreText
                    break
                }

                // Consume word
                let wordStart = i
                var wordW = 0.0
                while i < n {
                    let b = buf[i]
                    if b < 0x20 || b >= 0x7F { return nil }
                    if b == 0x20 { break }
                    wordW += advances[Int(b)]
                    i += 1
                }
                let wordEnd = i

                let candW = (lineW == 0.0) ? (spacesW + wordW) : (lineW + spacesW + wordW)
                if candW <= width - fitMargin {
                    lineW = candW
                    if line == lineLimit {
                        lastWordEndOnLastLine = wordEnd
                    }
                } else if candW <= width + wrapMargin {
                    // Inside kerning ambiguity zone: defer to exact CoreText.
                    return nil
                } else {
                    // Clearly wraps to next line!
                    if line < lineLimit {
                        if lineW == 0.0 {
                            // Single word wider than column; defer to CoreText char-wrap
                            return nil
                        }
                        line += 1
                        lineStart = wordStart
                        if wordW > width - fitMargin {
                            return nil
                        }
                        lineW = wordW
                        if line == lineLimit {
                            lastWordEndOnLastLine = wordEnd
                        }
                    } else {
                        overflowed = true
                        cutByte = spaceStart > lineStart ? spaceStart : wordStart
                        break
                    }
                }
            }

            if !overflowed {
                // Entire text fits cleanly within `lineLimit` lines!
                var descends = false
                for k in lineStart..<n {
                    if descTable[Int(buf[k])] {
                        descends = true
                        break
                    }
                }
                return Measurement(result: .whole, lastLineDescends: descends)
            }

            // Text overflowed `lineLimit` lines!
            // Walk backward from the last fitting word on line `lineLimit` to find
            // the longest tidy whole-word prefix where prefix + "…" fits clearly.
            var attemptEnd = lastWordEndOnLastLine > 0 ? lastWordEndOnLastLine : cutByte
            while attemptEnd > 0 {
                // Tidy trailing punctuation/whitespace & joining words in-place on byte slice.
                var tidyEnd = attemptEnd
                while tidyEnd > 0 && dropTable[Int(buf[tidyEnd - 1])] {
                    tidyEnd -= 1
                }
                while tidyEnd > 0 {
                    var ws = tidyEnd
                    while ws > 0 && buf[ws - 1] != 0x20 { ws -= 1 }
                    if ws > 0 && WordTruncatedText.isASCIIJoiningWord(buf, start: ws, end: tidyEnd) {
                        tidyEnd = ws
                        while tidyEnd > 0 && dropTable[Int(buf[tidyEnd - 1])] {
                            tidyEnd -= 1
                        }
                    } else {
                        break
                    }
                }

                if tidyEnd == 0 {
                    return Measurement(result: .clipped, lastLineDescends: true)
                }

                if tidyEnd >= lineStart {
                    // Still on line `lineLimit`: compute exact width of line `lineLimit`!
                    var w = 0.0
                    for k in lineStart..<tidyEnd {
                        w += advances[Int(buf[k])]
                    }
                    let totalW = w + ellipsisW
                    if totalW <= width - fitMargin {
                        var descends = false
                        for k in lineStart..<tidyEnd {
                            if descTable[Int(buf[k])] {
                                descends = true
                                break
                            }
                        }
                        let endIdx = text.utf8.index(text.utf8.startIndex, offsetBy: tidyEnd)
                        return Measurement(
                            result: .shortened(String(text[..<endIdx])),
                            lastLineDescends: descends
                        )
                    } else if totalW <= width + wrapMargin {
                        return nil
                    }
                } else {
                    // Prefix dropped back onto an earlier line (< lineLimit) — guaranteed to fit!
                    // For lineLimit == 2, earlier line is line 1 (starts at 0).
                    if lineLimit > 2 { return nil }
                    var descends = false
                    for k in 0..<tidyEnd {
                        if descTable[Int(buf[k])] {
                            descends = true
                            break
                        }
                    }
                    let endIdx = text.utf8.index(text.utf8.startIndex, offsetBy: tidyEnd)
                    return Measurement(
                        result: .shortened(String(text[..<endIdx])),
                        lastLineDescends: descends
                    )
                }

                // Step back one word from `attemptEnd`
                var back = attemptEnd
                while back > 0 && buf[back - 1] != 0x20 { back -= 1 }
                while back > 0 && buf[back - 1] == 0x20 { back -= 1 }
                attemptEnd = back
            }

            return Measurement(result: .clipped, lastLineDescends: true)
        } ?? nil
    }

    /// Breaks `string` into at most `lineLimit` lines using CoreText's C
    /// `CTTypesetterSuggestLineBreak`. Stops immediately after `lineLimit`
    /// lines without ever laying out the remainder of long texts.
    private static func breakLines(
        _ string: String,
        width: Double,
        cfAttrs: CFDictionary,
        lineLimit: Int
    ) -> (fits: Bool, cutoffUTF16: Int, lastLineStart: Int, lastLineEnd: Int) {
        let totalUTF16 = string.utf16.count
        if totalUTF16 == 0 {
            return (true, 0, 0, 0)
        }
        guard let attr = CFAttributedStringCreate(kCFAllocatorDefault, string as CFString, cfAttrs) else {
            return (true, totalUTF16, 0, totalUTF16)
        }
        let typesetter = CTTypesetterCreateWithAttributedString(attr)

        var offset: CFIndex = 0
        var lastStart: CFIndex = 0
        var lastEnd: CFIndex = 0
        var line = 0

        while offset < totalUTF16 && line < lineLimit {
            let count = CTTypesetterSuggestLineBreak(typesetter, offset, width)
            if count <= 0 { break }
            lastStart = offset
            offset += count
            lastEnd = offset
            line += 1
        }

        if offset >= totalUTF16 {
            return (true, totalUTF16, lastStart, lastEnd)
        }
        return (false, offset, lastStart, lastEnd)
    }

    private static func coreTextMeasure(
        _ text: String,
        width: Double,
        font: UIFont,
        cfAttrs: CFDictionary,
        lineLimit: Int
    ) -> Measurement {
        let maxChars = max(64, Int(Double(lineLimit) * width / max(1, Double(font.pointSize) * 0.22)))
        let probeInput: String
        let wasCapped: Bool
        if text.utf16.count > maxChars,
           let endIdx = text.index(text.startIndex, offsetBy: maxChars, limitedBy: text.endIndex) {
            var wordLimit = endIdx
            while wordLimit < text.endIndex, !text[wordLimit].isWhitespace {
                wordLimit = text.index(after: wordLimit)
            }
            probeInput = String(text[..<wordLimit])
            wasCapped = wordLimit < text.endIndex
        } else {
            probeInput = text
            wasCapped = false
        }

        let initial = breakLines(probeInput, width: width, cfAttrs: cfAttrs, lineLimit: lineLimit)
        if initial.fits && !wasCapped {
            let descends = WordTruncatedText.rangeDescends(
                text,
                utf16Start: initial.lastLineStart,
                utf16End: initial.lastLineEnd
            )
            return Measurement(result: .whole, lastLineDescends: descends)
        }

        let safeUTF16 = min(initial.cutoffUTF16, text.utf16.count)
        var limit = String.Index(utf16Offset: safeUTF16, in: text)
        while limit < text.endIndex, !text[limit].isWhitespace {
            limit = text.index(after: limit)
        }
        if limit < text.endIndex {
            limit = text.index(after: limit)
        }

        var cursor = limit
        var lastCandidate: String?
        while let wordEnd = WordTruncatedText.previousWordEnd(in: text, before: cursor) {
            cursor = wordEnd
            let prefix = WordTruncatedText.tidy(text[..<wordEnd])
            if prefix.isEmpty || prefix == lastCandidate { continue }
            lastCandidate = prefix

            let withEllipsis = prefix + "…"
            let probe = breakLines(withEllipsis, width: width, cfAttrs: cfAttrs, lineLimit: lineLimit)
            if probe.fits {
                let descends = WordTruncatedText.rangeDescends(
                    withEllipsis,
                    utf16Start: probe.lastLineStart,
                    utf16End: probe.lastLineEnd
                )
                return Measurement(result: .shortened(prefix), lastLineDescends: descends)
            }
        }

        return Measurement(result: .clipped, lastLineDescends: true)
    }
}
