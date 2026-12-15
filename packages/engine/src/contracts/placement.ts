import { Schema } from "effect";

const Positive = Schema.Finite.check(Schema.isGreaterThan(0));
const NonNegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const PageIndex = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const PlacementSize = Schema.Struct({ width: Positive, height: Positive });
export type PlacementSize = typeof PlacementSize.Type;

export const PlacementBox = Schema.Tuple([
  Schema.Finite,
  Schema.Finite,
  Schema.Finite,
  Schema.Finite,
]);
export type PlacementBox = typeof PlacementBox.Type;

export const PlacementPage = Schema.Struct({
  pageIndex: PageIndex,
  mediaBox: PlacementBox,
  cropBox: PlacementBox,
  rotate: Schema.Int,
  userUnit: Schema.optional(Positive),
});
export type PlacementPage = typeof PlacementPage.Type;

export const SignaturePlacement = Schema.Struct({ page: PageIndex, rect: PlacementBox });
export type SignaturePlacement = typeof SignaturePlacement.Type;

export const NamedPlacement = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  placement: SignaturePlacement,
});
export type NamedPlacement = typeof NamedPlacement.Type;

export const PlacementViewport = Schema.Struct({
  zoom: Positive,
  devicePixelRatio: Schema.optional(Positive),
});
export type PlacementViewport = typeof PlacementViewport.Type;

export const ViewerRect = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: NonNegative,
  height: NonNegative,
});
export type ViewerRect = typeof ViewerRect.Type;

export const PlacementTextItem = Schema.Struct({
  page: PageIndex,
  rect: PlacementBox,
  text: Schema.String,
});
export type PlacementTextItem = typeof PlacementTextItem.Type;

export const PlacementField = Schema.Struct({
  name: Schema.String,
  signed: Schema.Boolean,
  page: PageIndex,
  rect: PlacementBox,
});
export type PlacementField = typeof PlacementField.Type;

export const PlacementZoneKind = Schema.Literals(["signature", "rubric", "art"]);
export type PlacementZoneKind = typeof PlacementZoneKind.Type;

export const PlacementZone = Schema.Struct({
  kind: PlacementZoneKind,
  name: Schema.optional(Schema.String),
  page: PageIndex,
  rect: PlacementBox,
});
export type PlacementZone = typeof PlacementZone.Type;

export const PlacementRule = Schema.Struct({
  page: PageIndex,
  rect: PlacementBox,
  width: NonNegative,
});
export type PlacementRule = typeof PlacementRule.Type;

export const PlacementImage = Schema.Struct({ page: PageIndex, rect: PlacementBox });
export type PlacementImage = typeof PlacementImage.Type;

export const PlacementContext = Schema.Struct({
  pages: Schema.Array(PlacementPage),
  text: Schema.Array(PlacementTextItem),
  rules: Schema.Array(PlacementRule),
  images: Schema.Array(PlacementImage),
  textPages: Schema.Array(PageIndex),
  textLimited: Schema.Boolean,
  fields: Schema.Array(PlacementField),
  zones: Schema.Array(PlacementZone),
});
export type PlacementContext = typeof PlacementContext.Type;

export const PlacementAnchorKind = Schema.Literals(["signatureLine", "label", "line"]);
export type PlacementAnchorKind = typeof PlacementAnchorKind.Type;

export const PlacementAnchor = Schema.Struct({
  kind: PlacementAnchorKind,
  page: PageIndex,
  rect: PlacementBox,
  text: Schema.String,
});
export type PlacementAnchor = typeof PlacementAnchor.Type;

export const PlacementWarning = Schema.Union([
  Schema.TaggedStruct("outsidePage", {}),
  Schema.TaggedStruct("outsideSafeArea", { margin: NonNegative }),
  Schema.TaggedStruct("textOverlap", { text: Schema.String, rect: PlacementBox }),
  Schema.TaggedStruct("fieldOverlap", {
    name: Schema.String,
    signed: Schema.Boolean,
    rect: PlacementBox,
  }),
  Schema.TaggedStruct("placementOverlap", { name: Schema.String, rect: PlacementBox }),
  Schema.TaggedStruct("zoneOverlap", { zone: PlacementZone }),
]);
export type PlacementWarning = typeof PlacementWarning.Type;

export const PlacementSuggestion = Schema.Union([
  Schema.TaggedStruct("zone", { placement: SignaturePlacement, zone: PlacementZone }),
  Schema.TaggedStruct("anchor", { placement: SignaturePlacement, anchor: PlacementAnchor }),
  Schema.TaggedStruct("freeSpace", { placement: SignaturePlacement }),
]);
export type PlacementSuggestion = typeof PlacementSuggestion.Type;

export const RubricNotice = Schema.Union([
  Schema.TaggedStruct("textUnknown", { page: PageIndex }),
  Schema.TaggedStruct("noSpace", { page: PageIndex }),
  Schema.TaggedStruct("overContent", { placement: SignaturePlacement }),
]);
export type RubricNotice = typeof RubricNotice.Type;

export const RubricPlan = Schema.Struct({
  placements: Schema.Array(SignaturePlacement),
  notices: Schema.Array(RubricNotice),
});
export type RubricPlan = typeof RubricPlan.Type;

export const PlacementCorner = Schema.Literals([
  "bottomRight",
  "bottomLeft",
  "topRight",
  "topLeft",
]);
export type PlacementCorner = typeof PlacementCorner.Type;

export const PlacementOptionsSchema = Schema.Struct({
  safeMargin: Schema.optional(NonNegative),
  minWidth: Schema.optional(Positive),
});
export type PlacementOptions = typeof PlacementOptionsSchema.Type;
