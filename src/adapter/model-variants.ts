/**
 * Model-variant helpers (adapter-local, pure): splitting a
 * `provider/model#variant` ref, deciding from the host model catalog
 * whether a configured variant is supported, and recognising the host's
 * variant-rejection errors.
 *
 * A bare ref (`provider/model`, no `#variant` suffix) is the host default
 * — there is no literal `#auto` special case in the host schema (the
 * variant id is an opaque branded string), and a variant-less model would
 * reject `#auto` too. "Drop the variant" therefore always means rewriting
 * to the bare ref, never to `#auto`.
 *
 * Catalog rule: the supported-variant map only carries entries for models
 * whose catalog entry actually carried a `variants` field (an empty array
 * is authoritative: the model supports NO variants). A model missing from
 * the map — unknown model, field absent, or the whole catalog unavailable
 * — is a catalog miss and fail-open: its configured variant is kept
 * untouched (the reactive backstop in dispatch.ts/plugin.ts then covers a
 * host rejection).
 */

/** Split a `provider/model#variant` ref at the first `#`. */
function splitVariantRef(ref: string): { bare: string; variant?: string } {
  const hash = ref.indexOf('#');
  if (hash < 0) return { bare: ref };
  const variant = ref.slice(hash + 1);
  return variant === '' ? { bare: ref.slice(0, hash) } : { bare: ref.slice(0, hash), variant };
}

/** The bare `provider/model` ref: the `#variant` suffix (if any) dropped to the host default. */
export function stripVariantSuffix(ref: string): string {
  return splitVariantRef(ref).bare;
}

/** True when the ref carries a non-empty `#variant` suffix. */
function hasVariantSuffix(ref: string | null | undefined): boolean {
  return typeof ref === 'string' && splitVariantRef(ref).variant !== undefined;
}

/**
 * Apply the runtime strip-set: a full ref the host has already rejected
 * for its variant rewrites to the bare ref; anything else passes through.
 */
export function applyVariantStripSet<T extends string>(
  ref: T,
  strippedRefs: ReadonlySet<string> | undefined,
): string {
  if (!strippedRefs || !strippedRefs.has(ref)) return ref;
  return stripVariantSuffix(ref);
}

/**
 * Drop an unsupported `#variant` suffix, returning the bare host-default
 * ref. Rules: a ref in the runtime strip-set always drops; a catalog-known
 * model (present in `supportedVariants`, empty set included) drops any
 * configured variant it does not define; a supported variant keeps; a
 * catalog miss (model absent from the map) keeps untouched (fail-open).
 */
export function stripUnsupportedVariant(
  ref: string,
  supportedVariants: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  strippedRefs?: ReadonlySet<string>,
): string {
  const { bare, variant } = splitVariantRef(ref);
  if (variant === undefined) return ref;
  if (strippedRefs?.has(ref)) return bare;
  const supported = supportedVariants?.get(bare);
  if (supported === undefined) return ref;
  return supported.has(variant) ? ref : bare;
}

/** Host wordings for "that variant does not exist on this model". */
const VARIANT_REJECTION =
  /(has no variants?|omit the variant|no such variant|unknown variant|variant .{0,60}(not found|not defined|not supported|does not exist))/i;

/** Best-effort message text from a host error value (mirrors dispatch.errorMessage). */
function variantErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return '';
}

/**
 * True when a message is the host rejecting a model variant the model does
 * not define. When `ref` is given it must carry a `#variant` suffix — a
 * variant rejection is only meaningful (and only actionable: strip to
 * bare) when the bound/current ref actually named a variant. Without a
 * ref this is a pure message test.
 */
function isVariantRejectionMessage(message: string, ref?: string | null): boolean {
  if (!VARIANT_REJECTION.test(message)) return false;
  if (ref === undefined || ref === null) return true;
  return hasVariantSuffix(ref);
}

/**
 * True when `error` is the host rejecting the variant carried by `ref`
 * (see {@link isVariantRejectionMessage}). Deliberately NOT a provider
 * failure: the same model at its bare ref is the retry, so no chain entry
 * is consumed — callers strip to bare instead of advancing the chain.
 */
export function isVariantRejection(error: unknown, ref?: string | null): boolean {
  return isVariantRejectionMessage(variantErrorMessage(error), ref);
}
