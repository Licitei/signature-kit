---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## `diffPdfs` and `embedOcrTextLayer`: exact line changes, soft masks and Unicode text

`diffPdfs` compares lines with Myers' linear-space algorithm instead of a table capped at 262,144 cells, so pages with more than about 512 lines no longer report unchanged lines as modified. The result is a shortest edit script while each section needs at most 1,022 edits among lines found on both sides. Past that limit the result is still a valid edit script, but it may report a line that moved as removed and added. A `modified` change always has two different texts.

`diffPdfs` no longer reports a page as `identical` when a side has content it could not decode or draw faithfully. It first hashes everything that can affect what a page paints, and pages with the same hash are `identical` without being drawn. The other pages are drawn and compared, and a new field on each page and on the report, `incompleteReasons` (`annotation`, `color`, `content`, `font`, `image`, `pattern`, `resolution`, `stroke`, `substitutedFont`, `transparency`), names every feature they use that is not drawn faithfully. A page without a visible difference but with a reason gets the new status `incomplete`. JPEG 2000 images, damaged streams and fonts, ICC and CMYK colors, blend modes, dashed lines and fonts that are not embedded are examples. A changed page can have reasons too. Code that switches over `status` needs a branch for `incomplete`.

The visual comparison now applies soft masks and mattes of images, line caps, joins and explicitly closed paths, strokes under a matrix that scales the axes differently, clip shapes, and radial and non-extended gradients. Changes to any of these were reported as `identical`. Fills, strokes and images thinner than one pixel are drawn at least one pixel wide, measured on the page and not in the scaled coordinates of the drawing, and fills without area are not drawn. Text outside the page no longer paints its edge. Pages of different sizes are compared at one scale, aligned at their top left corner, `changedRegions` can extend past the left page when the right page is larger, and `visualDiffRatio` counts only the area that at least one of the pages covers. Pages are rendered one pair at a time instead of keeping every page of both documents in memory.

`hasNumericChange` now sees sign changes (`100,00` and `-100,00`) and currency codes after the amount (`100 EUR` and `100 USD`).

`embedOcrTextLayer` keeps the text it receives. Characters outside WinAnsi use an invisible Type 0 font with a `ToUnicode` map instead of being replaced by `?` or a similar letter, and decomposed accents keep their combining marks. Right-to-left words are stored in logical order, so readers that assume visual order, such as `pdftotext`, return them reversed. Leading and trailing white space is still removed. A word with a control character, U+FEFF or U+FFFD fails with `pdfCore.INVALID_OPTIONS`. A word whose box has no area keeps its text, and a call without words returns the document unchanged.

A line or curve that continues after a closed subpath starts at the point where that subpath began. Before, `renderPages`, `diffPdfs` and every other user of the renderer dropped a line drawn after a rectangle. `Range` now also limits exponential functions, so gradients and spot colors that use it are drawn with the limited values, and references are followed in `Interpolate`, in the ends of a gradient's `Extend`, and in the type, policy and operators of a layer membership.
