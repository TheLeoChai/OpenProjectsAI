import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation";

/**
 * Structured output for one turn, independent of provider: ask for a fenced JSON object
 * matching the schema at the end of the reply, then pull out the last one and validate it.
 */
export interface StructuredRequest {
  schema: Record<string, unknown>;
  /** Validation errors for a parsed value, or an empty list when it matches. */
  validate: (value: unknown) => string[];
  /** Correction turns still allowed when the reply does not match. */
  retries: number;
}

const validators = new AjvJsonSchemaValidator();

/** Compile up front, so a bad schema fails the call instead of every reply. */
export function structuredRequest(
  schema: Record<string, unknown> | undefined,
  retries: number,
): StructuredRequest | undefined {
  if (!schema) return undefined;
  let check: ReturnType<typeof validators.getValidator>;
  try {
    check = validators.getValidator(schema as JsonSchemaType);
  } catch (e) {
    throw new Error(`output_schema is not a valid JSON Schema: ${e instanceof Error ? e.message : String(e)}`);
  }
  return {
    schema,
    retries,
    validate: (value) => {
      const r = check(value);
      return r.valid ? [] : [r.errorMessage];
    },
  };
}

export function withOutputInstruction(prompt: string, req: StructuredRequest): string {
  return (
    `${prompt}\n\n---\n\nEnd your reply with exactly one JSON object that matches this JSON Schema, ` +
    "in a fenced ```json code block. It must be the last fenced block in the reply. Write anything " +
    `else you want to say before it.\n\n\`\`\`json\n${JSON.stringify(req.schema, null, 2)}\n\`\`\``
  );
}

export function correctionPrompt(errors: string[], req: StructuredRequest): string {
  return (
    "Your reply did not end with JSON matching the required schema:\n" +
    errors.map((e) => `- ${e}`).join("\n") +
    "\n\nReply with only the corrected JSON object, in a fenced ```json code block, matching:\n\n" +
    `\`\`\`json\n${JSON.stringify(req.schema, null, 2)}\n\`\`\``
  );
}

/** The value of the last fenced JSON block, or the reasons there is none that fits. */
export function extractStructured(
  text: string,
  req: StructuredRequest,
): { ok: true; value: unknown } | { ok: false; errors: string[] } {
  const blocks = [...text.matchAll(/```[ \t]*(?:json[c5]?)?[ \t]*\r?\n([\s\S]*?)```/gi)].map((m) => m[1]);
  // A bare object with no fence is still an answer, if that is all the reply is.
  if (!blocks.length && /^\s*[{[]/.test(text)) blocks.push(text);
  if (!blocks.length) return { ok: false, errors: ["no fenced ```json block found in the reply"] };
  let value: unknown;
  try {
    value = JSON.parse(blocks[blocks.length - 1]);
  } catch (e) {
    return { ok: false, errors: [`the last fenced block is not valid JSON: ${e instanceof Error ? e.message : String(e)}`] };
  }
  const errors = req.validate(value);
  return errors.length ? { ok: false, errors } : { ok: true, value };
}
