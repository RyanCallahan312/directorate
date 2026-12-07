const id = <const Role extends string>(role: Role) =>
  `directorate_${role}` as const;

export const AgentIds = {
  liaison: id("liaison"),
  auditor: id("auditor"),
  seat: id("seat"),
  compliance: id("compliance"),
} as const;
