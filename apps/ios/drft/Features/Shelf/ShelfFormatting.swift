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
    private static var cachedDayEndMs: Double = -Double.infinity
    private static var lastEnvSyncTime: CFAbsoluteTime = CFAbsoluteTimeGetCurrent()

    // Precomputed DST transition table (typically ~16 entries covering 2020..now+2y)
    // so historical timestamp offsets resolve in O(1) pure integer comparisons with
    // zero ObjC NSTimeZone bridges. Falls back to half-hour bucket cache outside range.
    private static var fixedTZOffsetSeconds: Int? = detectFixedOffset(cachedTimeZone)
    private static var tzTransitionRangeStart: Int64 = 0
    private static var tzTransitionRangeEnd: Int64 = 0
    private static var tzTransitions: [(startSec: Int64, offset: Int)] = buildTransitionTable(for: cachedTimeZone)
    private static var tzOffsetByHour: [Int64: Int] = [:]
    private static var dayLabelCache: [Int: (shortWeekday: String, longWeekday: String, dayMonth: String, dayMonthYear: String, year: Int)] = [:]

    private static func detect24HourClock(locale: Locale) -> Bool {
        let template = DateFormatter.dateFormat(fromTemplate: "j", options: 0, locale: locale) ?? ""
        return !template.contains("a")
    }

    /// If the timezone has no upcoming or recent DST transitions (e.g. UTC),
    /// its GMT offset is constant; otherwise query the precomputed table.
    private static func detectFixedOffset(_ tz: TimeZone) -> Int? {
        tz.nextDaylightSavingTimeTransition == nil ? tz.secondsFromGMT() : nil
    }

    private static func buildTransitionTable(for tz: TimeZone) -> [(startSec: Int64, offset: Int)] {
        guard tz.nextDaylightSavingTimeTransition != nil else {
            tzTransitionRangeStart = 0
            tzTransitionRangeEnd = 0
            return []
        }
        let startSec: Int64 = 1_577_836_800 // 2020-01-01T00:00:00Z
        let endSec = Int64(Date.now.timeIntervalSince1970) + 2 * 366 * 86_400
        var entries: [(startSec: Int64, offset: Int)] = []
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
        tzTransitionRangeStart = startSec
        tzTransitionRangeEnd = endSec
        return entries
    }

    /// Call on timezone/locale change notifications to invalidate caches immediately.
    static func invalidateEnvironmentCache() {
        lastEnvSyncTime = -Double.infinity
        syncEnvironmentIfNeeded(force: true)
    }

    private static func syncEnvironmentIfNeeded(force: Bool = false) {
        let now = CFAbsoluteTimeGetCurrent()
        // Checking TimeZone.current / Locale.current bridges through CF locks;
        // throttle implicit checks to once per second (explicit notifications
        // call invalidateEnvironmentCache() immediately).
        if !force && now - lastEnvSyncTime < 1.0 {
            return
        }
        lastEnvSyncTime = now
        let currentTZ = TimeZone.current
        let currentLoc = Locale.current
        if currentTZ != cachedTimeZone {
            cachedTimeZone = currentTZ
            cachedCalendar.timeZone = currentTZ
            fixedTZOffsetSeconds = detectFixedOffset(currentTZ)
            tzTransitions = buildTransitionTable(for: currentTZ)
            tzOffsetByHour.removeAll(keepingCapacity: true)
            cachedDayContext = nil
            dayLabelCache.removeAll(keepingCapacity: true)
        }
        if currentLoc != cachedLocale {
            cachedLocale = currentLoc
            uses24HourClock = detect24HourClock(locale: currentLoc)
        }
    }

    /// Converts local Unix seconds to Gregorian (year, month 1..12, day 1..31,
    /// weekday 0=Sun..6=Sat, hour 0..23, minute 0..59) in pure O(1) integer arithmetic.
    private static func civilParts(fromEpochSeconds epochSeconds: Double) -> (
        localDay: Int,
        year: Int,
        month: Int,
        day: Int,
        weekday: Int,
        hour: Int,
        minute: Int
    ) {
        let epochFloor = Int64(floor(epochSeconds))
        let offset: Int
        if let fixed = fixedTZOffsetSeconds {
            offset = fixed
        } else if epochFloor >= tzTransitionRangeStart && epochFloor < tzTransitionRangeEnd && !tzTransitions.isEmpty {
            // Most thoughts are recent, so scanning backward from the latest
            // DST transition hits in 1–3 integer comparisons.
            var resolved = tzTransitions[0].offset
            var i = tzTransitions.count - 1
            while i >= 0 {
                if epochFloor >= tzTransitions[i].startSec {
                    resolved = tzTransitions[i].offset
                    break
                }
                i -= 1
            }
            offset = resolved
        } else {
            let halfHourBucket = epochFloor >= 0 ? epochFloor / 1_800 : (epochFloor - 1_799) / 1_800
            if let cached = tzOffsetByHour[halfHourBucket] {
                offset = cached
            } else {
                let resolved = cachedTimeZone.secondsFromGMT(for: Date(timeIntervalSince1970: Double(halfHourBucket * 1_800)))
                if tzOffsetByHour.count >= 2_048 {
                    tzOffsetByHour.removeAll(keepingCapacity: true)
                }
                tzOffsetByHour[halfHourBucket] = resolved
                offset = resolved
            }
        }
        let localSec = epochFloor + Int64(offset)
        var localDay = Int(localSec / 86_400)
        var rem = Int(localSec % 86_400)
        if rem < 0 {
            rem += 86_400
            localDay -= 1
        }
        let hour = rem / 3_600
        let minute = (rem % 3_600) / 60

        // Howard Hinnant's civil_from_days (days since 1970-01-01, which was Thursday = 4).
        var wd = (localDay + 4) % 7
        if wd < 0 { wd += 7 }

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
        return (localDay, y, m, d, wd, hour, minute)
    }

    private static func dayStrings(for localDay: Int, year: Int, month: Int, day: Int, weekday: Int) -> (
        shortWeekday: String,
        longWeekday: String,
        dayMonth: String,
        dayMonthYear: String,
        year: Int
    ) {
        if let cached = dayLabelCache[localDay] {
            return cached
        }
        let mShort = monthShort[month - 1]
        let dm = "\(day) \(mShort)"
        let yy = abs(year) % 100
        let dmy = yy < 10 ? "\(dm) 0\(yy)" : "\(dm) \(yy)"
        let entry = (
            shortWeekday: weekdayShort[weekday],
            longWeekday: weekdayLong[weekday],
            dayMonth: dm,
            dayMonthYear: dmy,
            year: year
        )
        if dayLabelCache.count >= 512 {
            dayLabelCache.removeAll(keepingCapacity: true)
        }
        dayLabelCache[localDay] = entry
        return entry
    }

    private static func formatClock(hour: Int, minute: Int, lowercase: Bool) -> String {
        let minStr = minute < 10 ? "0\(minute)" : "\(minute)"
        if uses24HourClock {
            return "\(hour):\(minStr)"
        }
        let isPM = hour >= 12
        let h12 = hour % 12 == 0 ? 12 : hour % 12
        let suffix = isPM ? (lowercase ? "pm" : "PM") : (lowercase ? "am" : "AM")
        return "\(h12):\(minStr) \(suffix)"
    }

    static func dayContext(for now: Date = .now) -> DayContext {
        syncEnvironmentIfNeeded()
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
        cachedDayEndMs = tomorrowStart.timeIntervalSince1970 * 1_000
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

    static func group(for milliseconds: Double, context: DayContext) -> ShelfGroup {
        if milliseconds >= context.todayStartMs {
            return .today
        }
        return milliseconds >= context.sixDaysAgoStartMs ? .thisWeek : .earlier
    }

    static func group(for milliseconds: Double, now: Date) -> ShelfGroup {
        group(for: milliseconds, context: dayContext(for: now))
    }

    /// "Wednesday 9 December" for the capture header.
    static func captureDay(for date: Date = .now) -> String {
        syncEnvironmentIfNeeded()
        let p = civilParts(fromEpochSeconds: date.timeIntervalSince1970)
        return "\(weekdayLong[p.weekday]) \(p.day) \(monthLong[p.month - 1])"
    }

    /// "4:21 pm" with a plain space before am/pm, as on web.
    static func time(for date: Date) -> String {
        syncEnvironmentIfNeeded()
        let p = civilParts(fromEpochSeconds: date.timeIntervalSince1970)
        return formatClock(hour: p.hour, minute: p.minute, lowercase: false)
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
        let p = civilParts(fromEpochSeconds: milliseconds / 1_000)
        let strings = dayStrings(for: p.localDay, year: p.year, month: p.month, day: p.day, weekday: p.weekday)
        let day: String
        if group(for: milliseconds, context: context) == .earlier {
            day = p.year == context.currentYear ? strings.dayMonth : strings.dayMonthYear
        } else {
            day = strings.longWeekday
        }
        return "\(day) · \(formatClock(hour: p.hour, minute: p.minute, lowercase: true))"
    }

    static func ageLabel(
        for milliseconds: Double,
        group: ShelfGroup,
        context: DayContext
    ) -> String {
        let p = civilParts(fromEpochSeconds: milliseconds / 1_000)
        switch group {
        case .today:
            return formatClock(hour: p.hour, minute: p.minute, lowercase: true)
        case .thisWeek:
            return weekdayShort[p.weekday]
        case .earlier:
            let strings = dayStrings(for: p.localDay, year: p.year, month: p.month, day: p.day, weekday: p.weekday)
            return p.year == context.currentYear ? strings.dayMonth : strings.dayMonthYear
        }
    }

    static func ageLabel(for milliseconds: Double, now: Date = .now) -> String {
        let context = dayContext(for: now)
        return ageLabel(
            for: milliseconds,
            group: group(for: milliseconds, context: context),
            context: context
        )
    }

    /// Calendar day count between `milliseconds` and `now` in local time,
    /// using the pure-integer civil-day calculation.
    static func calendarDays(from milliseconds: Double, to now: Date = .now) -> Int {
        syncEnvironmentIfNeeded()
        let startDay = civilParts(fromEpochSeconds: milliseconds / 1_000).localDay
        let endDay = civilParts(fromEpochSeconds: now.timeIntervalSince1970).localDay
        return endDay - startDay
    }
}
