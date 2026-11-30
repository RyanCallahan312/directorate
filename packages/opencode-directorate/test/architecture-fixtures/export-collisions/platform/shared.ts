export const persisted = "original";
export const make = persisted;
export const layer = persisted;

export interface Trail {
  readonly source: string;
}

export { persisted as boundaryName, type Trail as BoundaryType };
