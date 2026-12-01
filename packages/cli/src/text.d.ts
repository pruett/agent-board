/** Markdown files imported as their text (Bun's text loader); `bun build --compile` embeds them. */
declare module "*.md" {
  const text: string
  export default text
}
