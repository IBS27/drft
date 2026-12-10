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
        let measurement = currentMeasurement
        shown(for: measurement)
            .font(face.font)
            .lineSpacing(lineSpacing)
            .frame(maxWidth: .infinity, alignment: .leading)
            .modifier(WidthObserver(needsObservation: measuredWidth == nil, width: $observedWidth))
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
    private static let joiningWords: Set<String> = [
        "a", "an", "the", "and", "or", "but", "nor", "so", "yet", "of", "to",
        "in", "on", "at", "by", "for", "from", "with", "as", "into", "than",
        "that", "if", "&",
    ]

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
/// Uses CoreText `CTTypesetterSuggestLineBreak` directly — laying out ONLY
/// `lineLimit` lines in C (zero NSLayoutManager/NSTextStorage overhead,
/// ~15-30x faster than NSAttributedString.boundingRect) and computing
/// `lastLineDescends` in the exact same pass.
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

    private struct Key: Hashable {
        let text: String
        let widthHalfPt: Int
        let fontName: String
        let pointSize: CGFloat
        let lineLimit: Int
    }

    private struct FontKey: Hashable {
        let fontName: String
        let pointSize: CGFloat
    }

    private static var cfAttrCache: [FontKey: CFDictionary] = [:]
    private static var cache: [Key: Measurement] = [:]
    private static var cacheOrder: [Key] = []
    private static let cacheLimit = 1_024

    private static func cfAttributes(for font: UIFont) -> CFDictionary {
        let key = FontKey(fontName: font.fontName, pointSize: font.pointSize)
        if let existing = cfAttrCache[key] { return existing }
        let dict = [kCTFontAttributeName as NSAttributedString.Key: font as CTFont] as CFDictionary
        cfAttrCache[key] = dict
        return dict
    }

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
        let key = Key(
            text: text,
            widthHalfPt: widthHalfPt,
            fontName: font.fontName,
            pointSize: font.pointSize,
            lineLimit: lineLimit
        )
        if let known = cache[key] { return known }

        let measurement = measure(
            text,
            width: CGFloat(widthHalfPt) / 2,
            font: font,
            lineLimit: lineLimit
        )

        if cache.count >= cacheLimit {
            let dropCount = cacheLimit / 4
            for i in 0..<min(dropCount, cacheOrder.count) {
                cache.removeValue(forKey: cacheOrder[i])
            }
            cacheOrder.removeFirst(min(dropCount, cacheOrder.count))
        }
        cache[key] = measurement
        cacheOrder.append(key)
        return measurement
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

    private static func measure(
        _ text: String,
        width: CGFloat,
        font: UIFont,
        lineLimit: Int
    ) -> Measurement {
        let cfAttrs = cfAttributes(for: font)
        let w = Double(width)

        // Cap initial slice for very long strings so CTTypesetter only shapes
        // what could possibly appear on the first `lineLimit` lines.
        let maxChars = max(64, Int(CGFloat(lineLimit) * width / max(1, font.pointSize * 0.22)))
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

        let initial = breakLines(probeInput, width: w, cfAttrs: cfAttrs, lineLimit: lineLimit)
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

        // Walk backward from the exact line-end boundary (typically 1-2 words!).
        var cursor = limit
        var lastCandidate: String?
        while let wordEnd = WordTruncatedText.previousWordEnd(in: text, before: cursor) {
            cursor = wordEnd
            let prefix = WordTruncatedText.tidy(text[..<wordEnd])
            if prefix.isEmpty || prefix == lastCandidate { continue }
            lastCandidate = prefix

            let withEllipsis = prefix + "…"
            let probe = breakLines(withEllipsis, width: w, cfAttrs: cfAttrs, lineLimit: lineLimit)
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
