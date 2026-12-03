import { z } from "zod";

const ForgePropsSchema = z
  .object({
    /** The PR to open once the store has it (a notification's `tab.new`). */
    select: z.string().min(1).optional().catch(undefined),
    /** The overlay's id, when this copy is a window (`mod.open`). */
    overlay: z.string().min(1).optional().catch(undefined),
  })
  .catch({});

/** What a copy of the mod is given by its layout block, `tab.new` or overlay. */
export type ForgeProps = z.infer<typeof ForgePropsSchema>;

/**
 * Parses the props `init` receives. Unknown keys and invalid values are
 * dropped, so a hand-edited layout or command never stops the mod.
 */
export function parseProps(value: unknown): ForgeProps {
  return ForgePropsSchema.parse(value);
}
