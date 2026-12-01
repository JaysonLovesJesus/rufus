/** Something Rufus saw. */
export interface Observation {
  app: string;
  title: string;
  url?: string;
  detail?: string;
  observedAt?: string;
  sourceEventId?: string;
  forwarded?: true;
  location?: true;
}
