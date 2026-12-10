import Foundation

enum ShelfGroup: CaseIterable, Hashable {
    case today
    case thisWeek
    case earlier

    var label: String {
        switch self {
        case .today:
            "Today"
        case .thisWeek:
            "This week"
        case .earlier:
            "Earlier"
        }
    }
}

@MainActor
enum ShelfFormatting {
    /// Precomputed day boundaries so grouping and labeling an entire shelf
    /// compares raw millisecond timestamps with zero Calendar/ICU work per row.
    struct DayContext: Equatable {
        let dateString: String
        let timeZoneIdentifier: String
        let todayStartMs: Double
        let sixDaysAgoStartMs: Double
        let currentYear: Int
        let currentYearStartMs: Double
        let nextYearStartMs: Double
    }

    private struct DayEntry {
        let shortWeekday: String
        let longWeekday: String
        let dayMonth: String
        let dayMonthYear: String
        let year: Int
    }

    private static let monthShort = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun",
        "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ]
    private static let monthLong = [
        "January", "February", "March", "April", "May", "June",
        "July", "August", "September", "October", "November", "December",
    ]
    private static let weekdayShort = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
    private static let weekdayLong = [
        "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
    ]

    private static var cachedTimeZone: TimeZone = .current
    private static var cachedLocale: Locale = .current
    private static var uses24HourClock: Bool = detect24HourClock(locale: cachedLocale)
    private static var cachedCalendar: Calendar = {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = cachedTimeZone
        return cal
    }()

    private static var cachedDayContext: DayContext?
    private static var cachedTodayStartMs: Double = Double.infinity
    private static var cachedSixDaysAgoStartMs: Double = Double.infinity
    private static var cachedCurrentYear: Int = 0
    private static var cachedDayEndMs: Double = -Double.infinity

    // Event-driven TZ/locale observers installed once (zero per-call clock polling).
    private static let observersInstalled: Bool = {
        let center = NotificationCenter.default
        center.addObserver(
            forName: .NSSystemTimeZoneDidChange,
            object: nil,
            queue: .main
        ) { _ in
            MainActor.assumeIsolated { ShelfFormatting.invalidateEnvironmentCache() }
        }
        center.addObserver(
            forName: NSLocale.currentLocaleDidChangeNotification,
            object: nil,
            queue: .main
        ) { _ in
            MainActor.assumeIsolated { ShelfFormatting.invalidateEnvironmentCache() }
        }
        return true
    }()

    // Precomputed DST transition table (2020..now+2y) + 1-entry MRU interval cache.
    private static var fixedTZOffsetSeconds: Int? = detectFixedOffset(cachedTimeZone)
    private static var tzTransitionTable: (entries: ContiguousArray<(startSec: Int64, offset: Int)>, start: Int64, end: Int64) = buildTransitionTable(for: cachedTimeZone)
    private static var lastTransStart: Int64 = 0
    private static var lastTransEnd: Int64 = 0
    private static var lastTransOffset: Int = 0
    private static var tzOffsetByHour: [Int64: Int] = [:]

    // Direct-indexed flat day-label cache centered around today (±2048 days).
    private static let dayRingSpan = 4_096
    private static let dayRingHalf = 2_048
    private static var dayRingBase: Int = Int(Date.now.timeIntervalSince1970 / 86_400) - 2_048
    private static var dayRing = ContiguousArray<DayEntry?>(repeating: nil, count: 4_096)
    private static var dayLabelOverflow: [Int: DayEntry] = [:]

    // Direct-indexed 1,440-entry clock string tables (zero string interpolation per row).
    private static var clockLower = ContiguousArray<String?>(repeating: nil, count: 1_440)
    private static var clockUpper = ContiguousArray<String?>(repeating: nil, count: 1_440)

    private static func detect24HourClock(locale: Locale) -> Bool {
        let template = DateFormatter.dateFormat(fromTemplate: "j", options: 0, locale: locale) ?? ""
        return !template.contains("a")
    }

    private static let dstProbeStartSec: Int64 = 1_577_836_800 // 2020-01-01T00:00:00Z

    private static func detectFixedOffset(_ tz: TimeZone) -> Int? {
        // Probe from 2020-01-01 rather than "now" so zones that abolished DST
        // recently (e.g. America/Mexico_City in 2022) still build the
        // historical transition table for older thoughts.
        tz.nextDaylightSavingTimeTransition(after: Date(timeIntervalSince1970: Double(dstProbeStartSec))) == nil
            ? tz.secondsFromGMT()
            : nil
    }

    private static func buildTransitionTable(for tz: TimeZone) -> (entries: ContiguousArray<(startSec: Int64, offset: Int)>, start: Int64, end: Int64) {
        let startSec: Int64 = dstProbeStartSec
        guard tz.nextDaylightSavingTimeTransition(after: Date(timeIntervalSince1970: Double(startSec))) != nil else {
            return ([], 0, 0)
        }
        let endSec = Int64(Date.now.timeIntervalSince1970) + 2 * 366 * 86_400
        var entries = ContiguousArray<(startSec: Int64, offset: Int)>()
        entries.reserveCapacity(24)

        var cursor = startSec
        entries.append((cursor, tz.secondsFromGMT(for: Date(timeIntervalSince1970: Double(cursor)))))
        for _ in 0..<64 {
            guard let next = tz.nextDaylightSavingTimeTransition(after: Date(timeIntervalSince1970: Double(cursor))) else {
                break
            }
            let nextSec = Int64(next.timeIntervalSince1970)
            if nextSec <= cursor || nextSec >= endSec {
                break
            }
            entries.append((nextSec, tz.secondsFromGMT(for: next)))
            cursor = nextSec
        }
        return (entries, startSec, endSec)
    }

    /// Call on timezone/locale change notifications to invalidate caches immediately.
    static func invalidateEnvironmentCache() {
        let currentTZ = TimeZone.current
        let currentLoc = Locale.current
        if currentTZ != cachedTimeZone {
            cachedTimeZone = currentTZ
            cachedCalendar.timeZone = currentTZ
            fixedTZOffsetSeconds = detectFixedOffset(currentTZ)
            tzTransitionTable = buildTransitionTable(for: currentTZ)
            lastTransStart = 0
            lastTransEnd = 0
            lastTransOffset = 0
            tzOffsetByHour.removeAll(keepingCapacity: true)
            cachedDayContext = nil
            cachedTodayStartMs = Double.infinity
            cachedSixDaysAgoStartMs = Double.infinity
            cachedDayEndMs = -Double.infinity
            for i in 0..<dayRingSpan { dayRing[i] = nil }
            dayLabelOverflow.removeAll(keepingCapacity: true)
        }
        if currentLoc != cachedLocale {
            cachedLocale = currentLoc
            uses24HourClock = detect24HourClock(locale: currentLoc)
            for i in 0..<1_440 {
                clockLower[i] = nil
                clockUpper[i] = nil
            }
        }
    }

    @inline(__always)
    private static func tzOffsetSeconds(forEpochFloor epochFloor: Int64) -> Int {
        if let fixed = fixedTZOffsetSeconds, epochFloor >= dstProbeStartSec {
            return fixed
        }
        if epochFloor >= lastTransStart && epochFloor < lastTransEnd {
            return lastTransOffset
        }
        let table = tzTransitionTable
        if epochFloor >= table.start && epochFloor < table.end && !table.entries.isEmpty {
            let n = table.entries.count
            var i = n - 1
            while i >= 0 {
                let start = table.entries[i].startSec
                if epochFloor >= start {
                    lastTransStart = start
                    lastTransEnd = (i + 1 < n) ? table.entries[i + 1].startSec : table.end
                    lastTransOffset = table.entries[i].offset
                    return lastTransOffset
                }
                i -= 1
            }
            return table.entries[0].offset
        }
        let halfHourBucket = epochFloor >= 0 ? epochFloor / 1_800 : (epochFloor - 1_799) / 1_800
        if let cached = tzOffsetByHour[halfHourBucket] {
            return cached
        }
        let resolved = cachedTimeZone.secondsFromGMT(for: Date(timeIntervalSince1970: Double(halfHourBucket * 1_800)))
        if tzOffsetByHour.count >= 2_048 {
            tzOffsetByHour.removeAll(keepingCapacity: true)
        }
        tzOffsetByHour[halfHourBucket] = resolved
        return resolved
    }

    @inline(__always)
    private static func localDayAndMinute(fromEpochSeconds epochSeconds: Double) -> (localDay: Int, minuteOfDay: Int) {
        let epochFloor = Int64(floor(epochSeconds))
        let localSec = epochFloor + Int64(tzOffsetSeconds(forEpochFloor: epochFloor))
        var localDay = Int(localSec / 86_400)
        var rem = Int(localSec % 86_400)
        if rem < 0 {
            rem += 86_400
            localDay -= 1
        }
        return (localDay, rem / 60)
    }

    @inline(__always)
    private static func buildDayEntry(for localDay: Int) -> DayEntry {
        var wd = (localDay + 4) % 7
        if wd < 0 { wd += 7 }

        // Howard Hinnant's civil_from_days
        let z = localDay + 719_468
        let era = (z >= 0 ? z : z - 146_096) / 146_097
        let doe = z - era * 146_097
        let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365
        var y = yoe + era * 400
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
        let mp = (5 * doy + 2) / 153
        let d = doy - (153 * mp + 2) / 5 + 1
        let m = mp + (mp < 10 ? 3 : -9)
        if m <= 2 { y += 1 }

        let dm = "\(d) \(monthShort[m - 1])"
        let yy = abs(y) % 100
        let dmy = yy < 10 ? "\(dm) 0\(yy)" : "\(dm) \(yy)"
        return DayEntry(
            shortWeekday: weekdayShort[wd],
            longWeekday: weekdayLong[wd],
            dayMonth: dm,
            dayMonthYear: dmy,
            year: y
        )
    }

    @inline(__always)
    private static func dayEntry(for localDay: Int) -> DayEntry {
        let slot = localDay - dayRingBase
        if slot >= 0 && slot < dayRingSpan {
            if let existing = dayRing[slot] {
                return existing
            }
            let built = buildDayEntry(for: localDay)
            dayRing[slot] = built
            return built
        }
        if let existing = dayLabelOverflow[localDay] {
            return existing
        }
        let built = buildDayEntry(for: localDay)
        if dayLabelOverflow.count >= 512 {
            dayLabelOverflow.removeAll(keepingCapacity: true)
        }
        dayLabelOverflow[localDay] = built
        return built
    }

    @inline(__always)
    private static func formatClock(minuteOfDay: Int, lowercase: Bool) -> String {
        if lowercase {
            if let cached = clockLower[minuteOfDay] { return cached }
        } else {
            if let cached = clockUpper[minuteOfDay] { return cached }
        }
        let hour = minuteOfDay / 60
        let minute = minuteOfDay % 60
        let minStr = minute < 10 ? "0\(minute)" : "\(minute)"
        let formatted: String
        if uses24HourClock {
            formatted = "\(hour):\(minStr)"
        } else {
            let isPM = hour >= 12
            let h12 = hour % 12 == 0 ? 12 : hour % 12
            let suffix = isPM ? (lowercase ? "pm" : "PM") : (lowercase ? "am" : "AM")
            formatted = "\(h12):\(minStr) \(suffix)"
        }
        if lowercase {
            clockLower[minuteOfDay] = formatted
        } else {
            clockUpper[minuteOfDay] = formatted
        }
        return formatted
    }

    @inline(__always)
    static func dayContext(for now: Date = .now) -> DayContext {
        _ = observersInstalled
        let nowMs = now.timeIntervalSince1970 * 1_000
        if let existing = cachedDayContext,
           nowMs >= existing.todayStartMs,
           nowMs < cachedDayEndMs {
            return existing
        }

        let todayStart = cachedCalendar.startOfDay(for: now)
        let tomorrowStart = cachedCalendar.date(byAdding: .day, value: 1, to: todayStart)
            ?? todayStart.addingTimeInterval(86_400)
        let sixDaysAgo = cachedCalendar.date(byAdding: .day, value: -6, to: todayStart)
            ?? todayStart
        let comps = cachedCalendar.dateComponents([.year, .month, .day], from: todayStart)
        let year = comps.year ?? 0
        let month = comps.month ?? 0
        let day = comps.day ?? 0
        let yearStart = cachedCalendar.date(from: DateComponents(year: year, month: 1, day: 1))
            ?? todayStart
        let nextYearStart = cachedCalendar.date(from: DateComponents(year: year + 1, month: 1, day: 1))
            ?? tomorrowStart

        let mStr = month < 10 ? "0\(month)" : "\(month)"
        let dStr = day < 10 ? "0\(day)" : "\(day)"
        let dateString = "\(year)-\(mStr)-\(dStr)"
        let context = DayContext(
            dateString: dateString,
            timeZoneIdentifier: cachedTimeZone.identifier,
            todayStartMs: todayStart.timeIntervalSince1970 * 1_000,
            sixDaysAgoStartMs: sixDaysAgo.timeIntervalSince1970 * 1_000,
            currentYear: year,
            currentYearStartMs: yearStart.timeIntervalSince1970 * 1_000,
            nextYearStartMs: nextYearStart.timeIntervalSince1970 * 1_000
        )
        cachedDayContext = context
        cachedTodayStartMs = context.todayStartMs
        cachedSixDaysAgoStartMs = context.sixDaysAgoStartMs
        cachedCurrentYear = year
        cachedDayEndMs = tomorrowStart.timeIntervalSince1970 * 1_000
        let todayLocalDay = localDayAndMinute(fromEpochSeconds: todayStart.timeIntervalSince1970 + 43_200).localDay
        if abs(todayLocalDay - (dayRingBase + dayRingHalf)) > 1_024 {
            dayRingBase = todayLocalDay - dayRingHalf
            for i in 0..<dayRingSpan { dayRing[i] = nil }
        }
        return context
    }

    static func localDate(for date: Date) -> String {
        dayContext(for: date).dateString
    }

    static func startOfNextDay(after date: Date) -> Date {
        let context = dayContext(for: date)
        if context == cachedDayContext, cachedDayEndMs.isFinite {
            return Date(timeIntervalSince1970: cachedDayEndMs / 1_000)
        }
        let start = cachedCalendar.startOfDay(for: date)
        return cachedCalendar.date(byAdding: .day, value: 1, to: start) ?? date.addingTimeInterval(86_400)
    }

    @inline(__always)
    private static func ensureBounds(for now: Date) {
        let nowMs = now.timeIntervalSince1970 * 1_000
        if nowMs >= cachedTodayStartMs && nowMs < cachedDayEndMs {
            return
        }
        _ = dayContext(for: now)
    }

    @inline(__always)
    static func group(for milliseconds: Double, context: DayContext) -> ShelfGroup {
        if milliseconds >= context.todayStartMs {
            return .today
        }
        return milliseconds >= context.sixDaysAgoStartMs ? .thisWeek : .earlier
    }

    @inline(__always)
    static func group(for milliseconds: Double, now: Date) -> ShelfGroup {
        ensureBounds(for: now)
        if milliseconds >= cachedTodayStartMs {
            return .today
        }
        return milliseconds >= cachedSixDaysAgoStartMs ? .thisWeek : .earlier
    }

    /// "Wednesday 9 December" for the capture header.
    static func captureDay(for date: Date = .now) -> String {
        _ = observersInstalled
        let (localDay, _) = localDayAndMinute(fromEpochSeconds: date.timeIntervalSince1970)
        var wd = (localDay + 4) % 7
        if wd < 0 { wd += 7 }
        let z = localDay + 719_468
        let era = (z >= 0 ? z : z - 146_096) / 146_097
        let doe = z - era * 146_097
        let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
        let mp = (5 * doy + 2) / 153
        let d = doy - (153 * mp + 2) / 5 + 1
        let m = mp + (mp < 10 ? 3 : -9)
        return "\(weekdayLong[wd]) \(d) \(monthLong[m - 1])"
    }

    /// "4:21 pm" with a plain space before am/pm, as on web.
    static func time(for date: Date) -> String {
        _ = observersInstalled
        let (_, minuteOfDay) = localDayAndMinute(fromEpochSeconds: date.timeIntervalSince1970)
        return formatClock(minuteOfDay: minuteOfDay, lowercase: false)
    }

    static func plainSpaces(_ text: String) -> String {
        if !text.contains("\u{202F}") && !text.contains("\u{00A0}") {
            return text
        }
        return text.replacingOccurrences(of: "\u{202F}", with: " ")
            .replacingOccurrences(of: "\u{00A0}", with: " ")
    }

    static func captureLine(for milliseconds: Double, now: Date = .now) -> String {
        let context = dayContext(for: now)
        let (localDay, minuteOfDay) = localDayAndMinute(fromEpochSeconds: milliseconds / 1_000)
        let entry = dayEntry(for: localDay)
        let day: String
        if group(for: milliseconds, context: context) == .earlier {
            day = entry.year == context.currentYear ? entry.dayMonth : entry.dayMonthYear
        } else {
            day = entry.longWeekday
        }
        return "\(day) · \(formatClock(minuteOfDay: minuteOfDay, lowercase: true))"
    }

    @inline(__always)
    static func ageLabel(
        for milliseconds: Double,
        group: ShelfGroup,
        context: DayContext
    ) -> String {
        let (localDay, minuteOfDay) = localDayAndMinute(fromEpochSeconds: milliseconds / 1_000)
        switch group {
        case .today:
            return formatClock(minuteOfDay: minuteOfDay, lowercase: true)
        case .thisWeek:
            var wd = (localDay + 4) % 7
            if wd < 0 { wd += 7 }
            return weekdayShort[wd]
        case .earlier:
            let entry = dayEntry(for: localDay)
            return entry.year == context.currentYear ? entry.dayMonth : entry.dayMonthYear
        }
    }

    @inline(__always)
    static func ageLabel(for milliseconds: Double, now: Date = .now) -> String {
        ensureBounds(for: now)
        let (localDay, minuteOfDay) = localDayAndMinute(fromEpochSeconds: milliseconds / 1_000)
        if milliseconds >= cachedTodayStartMs {
            return formatClock(minuteOfDay: minuteOfDay, lowercase: true)
        }
        if milliseconds >= cachedSixDaysAgoStartMs {
            var wd = (localDay + 4) % 7
            if wd < 0 { wd += 7 }
            return weekdayShort[wd]
        }
        let entry = dayEntry(for: localDay)
        return entry.year == cachedCurrentYear ? entry.dayMonth : entry.dayMonthYear
    }

    /// Calendar day count between `milliseconds` and `now` in local time,
    /// using the pure-integer civil-day calculation.
    static func calendarDays(from milliseconds: Double, to now: Date = .now) -> Int {
        _ = observersInstalled
        let startDay = localDayAndMinute(fromEpochSeconds: milliseconds / 1_000).localDay
        let endDay = localDayAndMinute(fromEpochSeconds: now.timeIntervalSince1970).localDay
        return endDay - startDay
    }
}
