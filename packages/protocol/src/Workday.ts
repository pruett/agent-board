/**
 * The owner's working day, and when a question with a default is answered with it (PRD A6, D4):
 * 2 hours after it was asked when that falls inside the working day, else at the next workday start.
 * Local time, every day of the week. The CLI fills it from config.toml `[owner] workday`
 * (`"09:00-18:00"`, also the value when unset).
 */
import { Context, Duration, Option } from "effect"

/** The working day as minutes after local midnight: from `start` to `end`, `start < end`. */
export interface WorkdayHours {
  readonly start: number
  readonly end: number
}

/** `[owner] workday` when unset. */
export const DEFAULT_WORKDAY = "09:00-18:00"

/** How long a question with a default waits before the board answers it, inside the working day. */
export const DEFAULT_AFTER = Duration.hours(2)

const clock = /^([01]\d|2[0-3]):([0-5]\d)$/

/** `"HH:MM-HH:MM"` (24-hour, start before end) as hours; none for anything else. */
export const parseWorkday = (text: string): Option.Option<WorkdayHours> => {
  const [from, to, ...rest] = text.split("-").map((s) => s.trim())
  if (from === undefined || to === undefined || rest.length > 0) return Option.none()
  const a = clock.exec(from)
  const b = clock.exec(to)
  if (a === null || b === null) return Option.none()
  const start = Number(a[1]) * 60 + Number(a[2])
  const end = Number(b[1]) * 60 + Number(b[2])
  return start < end ? Option.some({ start, end }) : Option.none()
}

/** The owner's working day; 09:00-18:00 local when nobody provides one. */
export const Workday: Context.Reference<WorkdayHours> = Context.Reference<WorkdayHours>("@agent-board/protocol/Workday", {
  defaultValue: () => Option.getOrThrow(parseWorkday(DEFAULT_WORKDAY)),
})

/** Local midnight of the day `at` falls in, plus `minutes`. */
const onDay = (at: Date, minutes: number) =>
  new Date(at.getFullYear(), at.getMonth(), at.getDate(), Math.floor(minutes / 60), minutes % 60).getTime()

/**
 * When a question asked at `asked` (ms since the epoch) is answered with its default: 2 hours later
 * when that is inside the working day, else the next workday start after it.
 */
export const dueAt = (asked: number, hours: WorkdayHours): number => {
  const candidate = asked + Duration.toMillis(DEFAULT_AFTER)
  const day = new Date(candidate)
  const start = onDay(day, hours.start)
  if (candidate < start) return start
  if (candidate <= onDay(day, hours.end)) return candidate
  return onDay(new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1), hours.start)
}

/** A due time as local `YYYY-MM-DD HH:MM`, for the question's text. */
export const localTime = (at: number): string => {
  const d = new Date(at)
  const two = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}
