import { describe, expect, it, vi } from "vitest";
import { LiveMirrorController } from "../src/sidepanel/mirror.js";
import type { VaultEntryDto } from "../src/shared/types.js";

describe("Side Panel LiveMirrorController & Fuzzy Placeholder Restoration", () => {
  it("renders streaming masked deltas with drifted placeholders ([PERSON 1], [[ORG_2]]) restored strictly in sidepanel", () => {
    const mirror = new LiveMirrorController();
    const vaultEntries: VaultEntryDto[] = [
      {
        token: "[[PERSON_1]]",
        entity_type: "PERSON",
        plaintext: "Rajesh Sharma",
        created_at: "2026-12-08T10:00:00Z",
        usage_count: 3,
      },
      {
        token: "[[ORG_2]]",
        entity_type: "ORG",
        plaintext: "Apex Infrastructure Pvt. Ltd.",
        created_at: "2026-12-08T10:00:00Z",
        usage_count: 2,
      },
      {
        token: "[[IN_PAN_1]]",
        entity_type: "IN_PAN",
        plaintext: "ABCDE1234F",
        created_at: "2026-12-08T10:00:00Z",
        usage_count: 1,
      },
    ];
    mirror.setVaultEntries(vaultEntries);

    // Stream initial delta with drifted placeholder `[PERSON 1]` and canonical `[[ORG_2]]`.
    mirror.applyDelta({
      type: "lps:assistant_delta",
      provider: "claude",
      messageId: "msg-42",
      maskedText:
        "Notice to [PERSON 1] on behalf of [[ORG_2]] (PAN: [IN_PAN 1]): filing due 31 March 2026.",
      timestamp: 1_700_000_000_000,
    });

    const container = document.createElement("div");
    const onSafeCopy = vi.fn();
    const onCopyMasked = vi.fn();

    mirror.render(container, {
      onSafeCopyDeanonymized: onSafeCopy,
      onCopyMasked,
    });

    const body = container.querySelector(".mirror-card-body");
    expect(body?.textContent).toBe(
      "Notice to Rajesh Sharma on behalf of Apex Infrastructure Pvt. Ltd. (PAN: ABCDE1234F): filing due 31 March 2026."
    );

    const header = container.querySelector(".mirror-card-header");
    expect(header?.textContent).toContain("3 restored (2 fuzzy)");

    const buttons = container.querySelectorAll("button");
    expect(buttons).toHaveLength(2);
    buttons[0]!.click();
    buttons[1]!.click();

    expect(onSafeCopy).toHaveBeenCalledTimes(1);
    expect(onCopyMasked).toHaveBeenCalledTimes(1);
    expect(onSafeCopy.mock.calls[0]?.[0].restoredText).toContain("Rajesh Sharma");
    expect(onCopyMasked.mock.calls[0]?.[0].maskedText).toContain("[PERSON 1]");
  });
});
