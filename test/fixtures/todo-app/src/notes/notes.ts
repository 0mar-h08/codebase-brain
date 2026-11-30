export interface NoteEntry {
  id: string;
  body: string;
  pinned: boolean;
}

export function createNote(
  id: string,
  body: string,
  pinned = false,
): NoteEntry {
  return {
    id,
    body: body.trim(),
    pinned,
  };
}
