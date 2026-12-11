import { test } from "node:test";
import assert from "node:assert/strict";
import { humanReason } from "./humanReason.js";

test("raw platform errors become Indonesian; our own text passes through", () => {
  assert.equal(humanReason("Media ID is not available"), "Ada gangguan sesaat di sisi platform. Biasanya cukup dicoba lagi.");
  assert.match(humanReason("Error validating access token: Session has expired"), /Sambungkan ulang/);
  assert.match(humanReason("The aspect ratio is not supported."), /9:16/);
  assert.match(humanReason("Some brand new English failure"), /ditolak platform/);
  assert.equal(humanReason("Media postingan tidak ditemukan"), "Media postingan tidak ditemukan");
  assert.equal(humanReason("Instagram gagal memproses media ini."), "Instagram gagal memproses media ini.");
  assert.equal(humanReason(""), "");
});
