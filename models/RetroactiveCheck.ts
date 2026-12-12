import { Schema, model } from "mongoose";
import { MessageApp } from "../types.ts";

export type RetroactiveCheckKind = "people" | "organisation";

/**
 * What the retroactive check knows about one followed entity: every
 * JORFSearch record seen for it so far, and when each app last checked it.
 *
 * `seen` is shared by every app, so a record found by one app's check still
 * counts as new for an app that has not checked since: each app compares a
 * record's `at` with its own `checkedAt`. An app that never checked an entity
 * uses `baselineAt`, the moment its history was first recorded.
 */
export interface IRetroactiveCheck {
  kind: RetroactiveCheckKind;
  // People `_id` as a string, or the organisation's wikidataId.
  ref: string;
  baselineAt: Date;
  seen: { id: string; at: Date }[];
  checkedAt: Partial<Record<MessageApp, Date>>;
}

const RetroactiveCheckSchema = new Schema<IRetroactiveCheck>(
  {
    kind: { type: String, enum: ["people", "organisation"], required: true },
    ref: { type: String, required: true },
    baselineAt: { type: Date, required: true },
    seen: {
      type: [{ id: String, at: Date, _id: false }],
      default: []
    },
    checkedAt: {
      Telegram: Date,
      WhatsApp: Date,
      Signal: Date,
      Matrix: Date,
      Tchap: Date,
      debug: Date
    }
  },
  { timestamps: true }
);

RetroactiveCheckSchema.index({ kind: 1, ref: 1 }, { unique: true });

export default model<IRetroactiveCheck>(
  "RetroactiveCheck",
  RetroactiveCheckSchema
);
