/**
 * Ids one request asks for. They travel in the request's address, and a server refuses an address that is too long
 * (a few hundred ids), so a longer list is read in parts. Up to this many is one request, as it always was.
 */
export const IDS_PER_READ = 100;

export function idParts(ids: readonly string[]): string[][] {
  const parts: string[][] = [];
  for (let i = 0; i < ids.length; i += IDS_PER_READ) parts.push(ids.slice(i, i + IDS_PER_READ));
  return parts;
}

/** The rows `read` answers for these ids, in no order across parts. A part that fails counts as no rows. */
export async function readByIds<T>(
  ids: readonly string[],
  read: (part: string[]) => PromiseLike<{ data: unknown }>,
): Promise<T[]> {
  const answers = await Promise.all(idParts(ids).map(read));
  return answers.flatMap((a) => (a.data ?? []) as T[]);
}
