import type { ScreenshotCapture, ScreenshotCapturer } from "@apptoria/core";

/** A capturer that never captures: every call is skipped as `not_configured` (design 6.4). */
export class NoScreenshotCapturer implements ScreenshotCapturer {
  constructor(private readonly reason = "no screenshot capturer is configured") {}

  async capture(): Promise<ScreenshotCapture> {
    return { status: "skipped", code: "not_configured", reason: this.reason };
  }
}
