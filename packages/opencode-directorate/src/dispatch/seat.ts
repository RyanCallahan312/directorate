import { Schema } from "effect";

export const ModelRef = Schema.String.check(
  Schema.makeFilter(
    (m: string) =>
      /^[^/\s#]+\/[^\s#]+(?<path>#[^\s#]+)?$/u.test(m) ||
      `Model ${m} must be "providerID/modelID" or "providerID/modelID#variant".`
  )
);

export const SeatSpecSchema = Schema.Struct({
  model: Schema.String.check(
    Schema.makeFilter(
      (m: string) =>
        /^[^/\s#]+\/[^\s#]+$/u.test(m) ||
        `Model ${m} must be "providerID/modelID"; put the thinking level in variant.`
    )
  ).annotate({ description: "providerID/modelID" }),
  variant: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Thinking level: one of the model's variant ids, such as high or xhigh.",
    })
  ),
});

export type SeatSpec = typeof SeatSpecSchema.Type;

export const seatRef = (s: SeatSpec) =>
  s.variant !== undefined && s.variant !== ""
    ? `${s.model}#${s.variant}`
    : s.model;

export class PanelSeat extends Schema.Class<
  PanelSeat,
  { readonly brand: unique symbol }
>("directorate/Seat")(SeatSpecSchema) {
  get ref() {
    return seatRef(this);
  }
}

export const DEFAULT_SEATS = [
  PanelSeat.make({ model: "openai/gpt-6.2-astra", variant: "xhigh" }),
  PanelSeat.make({ model: "claude-agent/claude-fable-5-2", variant: "high" }),
  PanelSeat.make({ model: "claude-agent/opus", variant: "high" }),
  PanelSeat.make({ model: "openai/gpt-6.2-sol", variant: "high" }),
  PanelSeat.make({ model: "github-copilot/gemini-4-neon", variant: "high" }),
];

export const DEFAULT_PANEL = DEFAULT_SEATS.map((s) => s.ref);
