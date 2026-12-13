---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Photos in compose

`Photo` places any user photo (JPEG, PNG or WebP, detected by signature) with `cover`/`contain` fit around a focal point, applies optional adjustments (exposure, levels, contrast, gamma, curve, saturation or grayscale, duotone/tritone from brand colors, blur, sharpen, edge enhancement, vignette, posterize) and resamples the photo to the printed size before embedding it as JPEG or as an indexed image when it has few colors. EXIF orientation is applied, embedded ICC profiles are converted to sRGB, and CMYK/YCCK JPEGs are converted to RGB. `Brand.photo` feeds the new `photo` letterhead design and the `BrandPhotoBand` helper.
