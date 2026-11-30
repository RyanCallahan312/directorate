// The Directive: the protocol gates and the report they let through. The slice's entry: filing the report, by
// directorate_report or automatically, and what follows a filing.
export {
  epilogue,
  FilingKindSchema,
  LiaisonFiling,
  noticeId,
  NoticeSchema,
  UnattendedFiling,
} from "./epilogue.ts";

export type { FilingKind } from "./epilogue.ts";

export { fileUnattended, issueDirective, registerReport } from "./filing.ts";
