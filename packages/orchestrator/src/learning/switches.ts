import {
  type LearningSettings,
  learningSettings,
  type Project,
  type ProjectVerifyConfig,
  ProjectVerifyConfigSchema,
} from "@apptoria/core";
import type { Ctx } from "../context.js";
import { autoMergeOn } from "../handlers/risk.js";
import { requireRunState } from "../run-state.js";

/** `brain/factory.json` of the product at the default branch tip, or {} (design 3.6). */
export async function readProductConfigAtTip(
  ctx: Ctx,
  project: Project,
): Promise<ProjectVerifyConfig> {
  try {
    const { headSha } = await ctx.d.host.inspect(project);
    const text = await ctx.d.host.readFileAt(project, headSha, "brain/factory.json");
    if (text === undefined) return {};
    const parsed = ProjectVerifyConfigSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

export type LearningSwitches = {
  settings: LearningSettings;
  /** Why the step is off, or undefined when it runs (design 6.5 step 1). */
  off?: string;
  /** Applying on its own (design 7.3), and why not. */
  autoApply: boolean;
  autoApplyOff?: string;
};

/**
 * The switches of the learning step (design 6.5 step 1 and 7.3): the config, the environment,
 * the product's `learning` block at the default branch tip, and, for applying on its own, every
 * automatic merge switch of milestone 4.
 */
export async function learningSwitches(ctx: Ctx, project: Project): Promise<LearningSwitches> {
  const settings = learningSettings(ctx.d.config);
  const product = await readProductConfigAtTip(ctx, project);
  const off = !settings.enabled
    ? "learning is off in the factory config"
    : ctx.d.env.learningOff
      ? "learning is off (APPTORIA_LEARNING)"
      : product.learning?.enabled === false
        ? "learning is off for this product"
        : undefined;
  const run = await requireRunState(ctx.d.runLog, ctx.ref);
  const autoMerge = autoMergeOn(
    ctx,
    product.risk?.autoMerge !== undefined ? { autoMerge: product.risk.autoMerge } : {},
    run,
  );
  const autoApplyOff = !settings.autoApply
    ? "applying notes automatically is off in the factory config"
    : product.learning?.autoApply === false
      ? "applying notes automatically is off for this product"
      : !autoMerge
        ? "automatic merge is off"
        : undefined;
  return {
    settings,
    ...(off !== undefined ? { off } : {}),
    autoApply: autoApplyOff === undefined,
    ...(autoApplyOff !== undefined ? { autoApplyOff } : {}),
  };
}
