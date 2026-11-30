import type { TestEvent } from "node:test/reporters";

const footer =
  /^(?:(?:tests|suites|pass|fail|cancelled|skipped|todo) \d+|duration_ms \d+(?:\.\d+)?)$/u;

export const diagnosticLine = (event: TestEvent) => {
  switch (event.type) {
    case "test:stdout":
    case "test:stderr": {
      return `${event.data.file}: ${event.data.message}`;
    }

    case "test:diagnostic": {
      const { file, level, message, nesting } = event.data;

      // Only the runner's totals are fileless, top-level info with these shapes.
      return file === undefined &&
        nesting === 0 &&
        level === "info" &&
        footer.test(message)
        ? null
        : `${file ?? "node:test"}: ${message}\n`;
    }

    default: {
      return null;
    }
  }
};
