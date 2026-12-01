/** My mind. Everything I think goes through here. */
export default async function think(thought: Thought, { understand }: Tools) {
  // I don't understand this yet, so my goal is to understand it.
  return understand(thought);
}

export interface Thought {
  about: string;
  /** Why it matters, from the owner's direction down to this. */
  why: string[];
}

export interface Tools {
  /** Ask AI what something means. Its answer is a guess. */
  ai(question: string, about?: unknown): Promise<string>;
  /** Stop here and work on understanding this. */
  understand(what: unknown): never;
}
