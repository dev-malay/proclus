// A build ends with a short summary in a fixed layout. The parser turns that
// text into the structured project summary the next build reads.

export type ProjectSummary = {
  description: string
  features: string[]
  issues: string[]
  files: string[]
}

const MAX_DESCRIPTION_CHARS = 200
const MAX_ITEM_CHARS = 160
const MAX_FEATURES = 8
const MAX_ISSUES = 5

// A build only sees the latest request. Earlier features stay in the summary
// unless the new reply mentions them again, so the saved summary describes the
// whole app instead of only the last change.
export function mergeSummaries(
  previous: ProjectSummary | null,
  next: ProjectSummary
): ProjectSummary {
  if (!previous) return next

  const description =
    next.description === "Generated app"
      ? previous.description
      : next.description

  return {
    description,
    features: capItems(
      uniqueItems([...previous.features, ...next.features]),
      MAX_FEATURES
    ),
    issues: next.issues,
    files: next.files
  }
}

function uniqueItems(items: string[]): string[] {
  return [...new Set(items.map((item) => item.trim()))].filter(
    (item) => item.length > 0
  )
}

export function parseProjectSummary(text: string): ProjectSummary {
  const lines = text.split("\n").map((line) => line.trim())
  const appInline = lines.find((line) => /^app\s*:/i.test(line))
  const appHeading = lines.findIndex((line) => headingName(line) === "app")
  const fallback = lines.find((line) => line.length > 0) ?? "Generated app"
  const description = appInline
    ? appInline.replace(/^app\s*:/i, "")
    : appHeading === -1
      ? fallback
      : nextContent(lines, appHeading)
  const completed = sectionItems(lines, ["completed"])
  const issues = sectionItems(lines, ["issues", "known issues"])

  return {
    description: cap(
      cleanInline(description) || "Generated app",
      MAX_DESCRIPTION_CHARS
    ),
    features: capItems(
      completed.length > 0 ? completed : allBullets(lines),
      MAX_FEATURES
    ),
    issues: capItems(
      issues.filter((item) => !/^none\.?$/i.test(item)),
      MAX_ISSUES
    ),
    files: []
  }
}

function nextContent(lines: string[], start: number): string {
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? ""
    if (line.length === 0) continue
    if (isSectionHeading(line)) return ""
    return cleanInline(isBullet(line) ? bulletText(line) : line)
  }

  return ""
}

function sectionItems(lines: string[], names: string[]): string[] {
  const start = lines.findIndex((line) => names.includes(headingName(line)))
  if (start === -1) return []

  const items: string[] = []

  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? ""
    if (line.length === 0) continue
    if (isSectionHeading(line)) break
    if (!isBullet(line)) continue

    items.push(cleanInline(bulletText(line)))
  }

  return items.filter((item) => item.length > 0)
}

function allBullets(lines: string[]): string[] {
  return lines
    .filter((line) => isBullet(line))
    .map((line) => cleanInline(bulletText(line)))
    .filter((item) => item.length > 0 && !/^none\.?$/i.test(item))
}

function isSectionHeading(line: string): boolean {
  if (/^#{1,6}\s/.test(line)) return true
  return ["app", "completed", "issues", "known issues"].includes(
    headingName(line)
  )
}

function headingName(line: string): string {
  return line
    .replace(/^#+\s*/, "")
    .replace(/[*_]/g, "")
    .replace(/:+\s*$/, "")
    .trim()
    .toLowerCase()
}

function isBullet(line: string): boolean {
  return /^([-*]|\d+\.)\s+/.test(line)
}

function bulletText(line: string): string {
  return line.replace(/^([-*]|\d+\.)\s+/, "").trim()
}

function cleanInline(text: string): string {
  return text.replace(/[*_`]/g, "").replace(/\s+/g, " ").trim()
}

function capItems(items: string[], max: number): string[] {
  return items.slice(0, max).map((item) => cap(item, MAX_ITEM_CHARS))
}

function cap(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max - 3)}...`
}
