/** Read asynchronously and let the caller recheck that the same terminal is still attached. */
export async function pasteTerminalText(
  read: (() => Promise<string>) | undefined,
  send: (text: string) => boolean,
): Promise<boolean> {
  if (!read) return false;
  try {
    const text = await read();
    return !text || send(text);
  } catch {
    return false;
  }
}
