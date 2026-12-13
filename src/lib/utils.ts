import { type ClassValue, clsx } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/**
 * Keeps a component's default tight title leading when a caller overrides the
 * font size. Tailwind-merge treats `text-*` as resetting a preceding
 * `leading-*`, so the default has to be restored after the caller's classes.
 */
export function cnWithDefaultLeading(base: string, className?: string) {
  const merged = cn(base, className)
  return merged.includes('leading-') ? merged : `${merged} leading-none`
}
