/** Only local templates, trusted catalog labels and response status numbers are public. */
export class ConnectorNotice extends Error {}

/** Discard provider error bodies, including potentially sensitive echoed request fields. */
export function checkResponse(response: Response, authHint: string): void {
  if (response.ok) return;
  void response.body?.cancel().catch(() => {});
  const { status } = response;
  if (status === 401 || status === 403) throw new ConnectorNotice(authHint);
  if (status === 429) throw new ConnectorNotice('تجاوزت حدّ الطلبات (429). أعد المحاولة بعد قليل.');
  if (status === 404) throw new ConnectorNotice('لم يجد المزوّد المطلوب (404).');
  throw new ConnectorNotice(`تعذّر إتمام طلب الموصل (HTTP ${status}).`);
}

/** Fetch, parser and filesystem exceptions may include credentials or user data. */
export function toolFailure(error: unknown) {
  const text = error instanceof ConnectorNotice ? error.message : 'تعذّر إتمام طلب الموصل. تحقّق من الربط وحاول مجددًا.';
  return { content: [{ type: 'text' as const, text }], isError: true };
}
