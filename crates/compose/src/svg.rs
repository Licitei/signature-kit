use crate::draw::{IDENTITY, concat};
use crate::graphic::canvas;
use crate::vector::{
    Drawing, Gradient, Group, Outline as Clip, Paint as Brush, Segment, Shape, Source, Stop,
    Stroke, Tint,
};
use alloc::borrow::Cow;
use alloc::collections::BTreeMap;
use core::f64::consts::{FRAC_PI_2, TAU};
use core::{fmt, ptr, str};

const FLAG_FILTER: u8 = 1 << 0;
const FLAG_MARKER: u8 = 1 << 1;
const FLAG_MARKER_END: u8 = 1 << 2;
const FLAG_MARKER_MID: u8 = 1 << 3;
const FLAG_MARKER_START: u8 = 1 << 4;
const FLAG_MASK: u8 = 1 << 5;
const KAPPA: f64 = 0.552_284_749_830_793_4;
const MAX_DEPTH: usize = 64;
const MAX_ELEMENTS: usize = 20_000;
const MAX_EXPANDED: usize = 50_000;
const MAX_GRADIENTS: usize = 256;
const MAX_NUMBER: f64 = 1e7_f64;
const MAX_RENDER_DEPTH: usize = 128;
const MAX_RULES: usize = 1024;
const MAX_SEGMENTS: usize = 200_000;
const MAX_SOURCE: usize = 2 * 1024 * 1024;
const MAX_USE_DEPTH: usize = 8;
const NAMED_COLOR_NAMES: &str = "aliceblue,antiquewhite,aqua,aquamarine,azure,beige,bisque,black,blanchedalmond,blue,blueviolet,brown,burlywood,cadetblue,chartreuse,chocolate,coral,cornflowerblue,cornsilk,crimson,cyan,darkblue,darkcyan,darkgoldenrod,darkgray,darkgreen,darkgrey,darkkhaki,darkmagenta,darkolivegreen,darkorange,darkorchid,darkred,darksalmon,darkseagreen,darkslateblue,darkslategray,darkslategrey,darkturquoise,darkviolet,deeppink,deepskyblue,dimgray,dimgrey,dodgerblue,firebrick,floralwhite,forestgreen,fuchsia,gainsboro,ghostwhite,gold,goldenrod,gray,green,greenyellow,grey,honeydew,hotpink,indianred,indigo,ivory,khaki,lavender,lavenderblush,lawngreen,lemonchiffon,lightblue,lightcoral,lightcyan,lightgoldenrodyellow,lightgray,lightgreen,lightgrey,lightpink,lightsalmon,lightseagreen,lightskyblue,lightslategray,lightslategrey,lightsteelblue,lightyellow,lime,limegreen,linen,magenta,maroon,mediumaquamarine,mediumblue,mediumorchid,mediumpurple,mediumseagreen,mediumslateblue,mediumspringgreen,mediumturquoise,mediumvioletred,midnightblue,mintcream,mistyrose,moccasin,navajowhite,navy,oldlace,olive,olivedrab,orange,orangered,orchid,palegoldenrod,palegreen,paleturquoise,palevioletred,papayawhip,peachpuff,peru,pink,plum,powderblue,purple,rebeccapurple,red,rosybrown,royalblue,saddlebrown,salmon,sandybrown,seagreen,seashell,sienna,silver,skyblue,slateblue,slategray,slategrey,snow,springgreen,steelblue,tan,teal,thistle,tomato,turquoise,violet,wheat,white,whitesmoke,yellow,yellowgreen";
const NAMED_COLOR_RGB: [[u8; 3]; 148] = [
    [0xf0, 0xf8, 0xff],
    [0xfa, 0xeb, 0xd7],
    [0x00, 0xff, 0xff],
    [0x7f, 0xff, 0xd4],
    [0xf0, 0xff, 0xff],
    [0xf5, 0xf5, 0xdc],
    [0xff, 0xe4, 0xc4],
    [0x00, 0x00, 0x00],
    [0xff, 0xeb, 0xcd],
    [0x00, 0x00, 0xff],
    [0x8a, 0x2b, 0xe2],
    [0xa5, 0x2a, 0x2a],
    [0xde, 0xb8, 0x87],
    [0x5f, 0x9e, 0xa0],
    [0x7f, 0xff, 0x00],
    [0xd2, 0x69, 0x1e],
    [0xff, 0x7f, 0x50],
    [0x64, 0x95, 0xed],
    [0xff, 0xf8, 0xdc],
    [0xdc, 0x14, 0x3c],
    [0x00, 0xff, 0xff],
    [0x00, 0x00, 0x8b],
    [0x00, 0x8b, 0x8b],
    [0xb8, 0x86, 0x0b],
    [0xa9, 0xa9, 0xa9],
    [0x00, 0x64, 0x00],
    [0xa9, 0xa9, 0xa9],
    [0xbd, 0xb7, 0x6b],
    [0x8b, 0x00, 0x8b],
    [0x55, 0x6b, 0x2f],
    [0xff, 0x8c, 0x00],
    [0x99, 0x32, 0xcc],
    [0x8b, 0x00, 0x00],
    [0xe9, 0x96, 0x7a],
    [0x8f, 0xbc, 0x8f],
    [0x48, 0x3d, 0x8b],
    [0x2f, 0x4f, 0x4f],
    [0x2f, 0x4f, 0x4f],
    [0x00, 0xce, 0xd1],
    [0x94, 0x00, 0xd3],
    [0xff, 0x14, 0x93],
    [0x00, 0xbf, 0xff],
    [0x69, 0x69, 0x69],
    [0x69, 0x69, 0x69],
    [0x1e, 0x90, 0xff],
    [0xb2, 0x22, 0x22],
    [0xff, 0xfa, 0xf0],
    [0x22, 0x8b, 0x22],
    [0xff, 0x00, 0xff],
    [0xdc, 0xdc, 0xdc],
    [0xf8, 0xf8, 0xff],
    [0xff, 0xd7, 0x00],
    [0xda, 0xa5, 0x20],
    [0x80, 0x80, 0x80],
    [0x00, 0x80, 0x00],
    [0xad, 0xff, 0x2f],
    [0x80, 0x80, 0x80],
    [0xf0, 0xff, 0xf0],
    [0xff, 0x69, 0xb4],
    [0xcd, 0x5c, 0x5c],
    [0x4b, 0x00, 0x82],
    [0xff, 0xff, 0xf0],
    [0xf0, 0xe6, 0x8c],
    [0xe6, 0xe6, 0xfa],
    [0xff, 0xf0, 0xf5],
    [0x7c, 0xfc, 0x00],
    [0xff, 0xfa, 0xcd],
    [0xad, 0xd8, 0xe6],
    [0xf0, 0x80, 0x80],
    [0xe0, 0xff, 0xff],
    [0xfa, 0xfa, 0xd2],
    [0xd3, 0xd3, 0xd3],
    [0x90, 0xee, 0x90],
    [0xd3, 0xd3, 0xd3],
    [0xff, 0xb6, 0xc1],
    [0xff, 0xa0, 0x7a],
    [0x20, 0xb2, 0xaa],
    [0x87, 0xce, 0xfa],
    [0x77, 0x88, 0x99],
    [0x77, 0x88, 0x99],
    [0xb0, 0xc4, 0xde],
    [0xff, 0xff, 0xe0],
    [0x00, 0xff, 0x00],
    [0x32, 0xcd, 0x32],
    [0xfa, 0xf0, 0xe6],
    [0xff, 0x00, 0xff],
    [0x80, 0x00, 0x00],
    [0x66, 0xcd, 0xaa],
    [0x00, 0x00, 0xcd],
    [0xba, 0x55, 0xd3],
    [0x93, 0x70, 0xdb],
    [0x3c, 0xb3, 0x71],
    [0x7b, 0x68, 0xee],
    [0x00, 0xfa, 0x9a],
    [0x48, 0xd1, 0xcc],
    [0xc7, 0x15, 0x85],
    [0x19, 0x19, 0x70],
    [0xf5, 0xff, 0xfa],
    [0xff, 0xe4, 0xe1],
    [0xff, 0xe4, 0xb5],
    [0xff, 0xde, 0xad],
    [0x00, 0x00, 0x80],
    [0xfd, 0xf5, 0xe6],
    [0x80, 0x80, 0x00],
    [0x6b, 0x8e, 0x23],
    [0xff, 0xa5, 0x00],
    [0xff, 0x45, 0x00],
    [0xda, 0x70, 0xd6],
    [0xee, 0xe8, 0xaa],
    [0x98, 0xfb, 0x98],
    [0xaf, 0xee, 0xee],
    [0xdb, 0x70, 0x93],
    [0xff, 0xef, 0xd5],
    [0xff, 0xda, 0xb9],
    [0xcd, 0x85, 0x3f],
    [0xff, 0xc0, 0xcb],
    [0xdd, 0xa0, 0xdd],
    [0xb0, 0xe0, 0xe6],
    [0x80, 0x00, 0x80],
    [0x66, 0x33, 0x99],
    [0xff, 0x00, 0x00],
    [0xbc, 0x8f, 0x8f],
    [0x41, 0x69, 0xe1],
    [0x8b, 0x45, 0x13],
    [0xfa, 0x80, 0x72],
    [0xf4, 0xa4, 0x60],
    [0x2e, 0x8b, 0x57],
    [0xff, 0xf5, 0xee],
    [0xa0, 0x52, 0x2d],
    [0xc0, 0xc0, 0xc0],
    [0x87, 0xce, 0xeb],
    [0x6a, 0x5a, 0xcd],
    [0x70, 0x80, 0x90],
    [0x70, 0x80, 0x90],
    [0xff, 0xfa, 0xfa],
    [0x00, 0xff, 0x7f],
    [0x46, 0x82, 0xb4],
    [0xd2, 0xb4, 0x8c],
    [0x00, 0x80, 0x80],
    [0xd8, 0xbf, 0xd8],
    [0xff, 0x63, 0x47],
    [0x40, 0xe0, 0xd0],
    [0xee, 0x82, 0xee],
    [0xf5, 0xde, 0xb3],
    [0xff, 0xff, 0xff],
    [0xf5, 0xf5, 0xf5],
    [0xff, 0xff, 0x00],
    [0x9a, 0xcd, 0x32],
];
const POW10: [f64; 23] = [
    1e0_f64, 1e1_f64, 1e2_f64, 1e3_f64, 1e4_f64, 1e5_f64, 1e6_f64, 1e7_f64, 1e8_f64, 1e9_f64,
    1e10_f64, 1e11_f64, 1e12_f64, 1e13_f64, 1e14_f64, 1e15_f64, 1e16_f64, 1e17_f64, 1e18_f64,
    1e19_f64, 1e20_f64, 1e21_f64, 1e22_f64,
];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum UnsupportedFeature {
    Filter,
    ForeignObject,
    Image,
    Marker,
    Mask,
    Pattern,
    Script,
}

impl UnsupportedFeature {
    const fn name(self) -> &'static str {
        match self {
            Self::Filter => "filter",
            Self::ForeignObject => "foreignObject",
            Self::Image => "image",
            Self::Marker => "marker",
            Self::Mask => "mask",
            Self::Pattern => "pattern",
            Self::Script => "script",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum SvgError {
    Depth,
    ElementLimit,
    Encoding,
    Entity,
    GradientLimit,
    Malformed,
    MissingRoot,
    Number,
    Path,
    PathLimit,
    Reference,
    Size,
    SourceLimit,
    StyleLimit,
    Text,
    Unsupported(UnsupportedFeature),
}

impl fmt::Display for SvgError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match *self {
            Self::Depth => f.write_str("SVG nesting is too deep"),
            Self::ElementLimit => f.write_str("SVG exceeds the element limit"),
            Self::Encoding => f.write_str("SVG is not valid UTF-8"),
            Self::Entity => f.write_str("SVG DOCTYPE entity declarations are not supported"),
            Self::GradientLimit => f.write_str("SVG exceeds the gradient limit"),
            Self::Malformed => f.write_str("SVG is not well-formed XML"),
            Self::MissingRoot => f.write_str("SVG root element is missing"),
            Self::Number => f.write_str("SVG numbers must be finite and within range"),
            Self::Path => f.write_str("SVG path data is invalid"),
            Self::PathLimit => f.write_str("SVG exceeds the path segment limit"),
            Self::Reference => f.write_str("SVG references are cyclic or too deep"),
            Self::Size => f.write_str("SVG size is invalid"),
            Self::SourceLimit => f.write_str("SVG exceeds the source size limit"),
            Self::StyleLimit => f.write_str("SVG stylesheet exceeds the rule limit"),
            Self::Text => f.write_str("SVG text is not supported; convert text to paths"),
            Self::Unsupported(feature) => {
                write!(f, "SVG {} elements are not supported", feature.name())
            }
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum Axis {
    Diagonal,
    Horizontal,
    Vertical,
}

#[derive(Debug)]
struct Document<'src> {
    elements: Vec<Element<'src>>,
    ids: BTreeMap<String, usize>,
    rules: Vec<Rule<'src>>,
    viewport: [f64; 2],
}

impl<'src> Document<'src> {
    fn declarations<'doc>(&'doc self, element: &'doc Element<'src>) -> Vec<(&'doc str, &'doc str)> {
        let mut list: Vec<(&str, &str)> = element
            .attributes
            .iter()
            .filter(|(name, _)| *name != "style")
            .map(|(name, value)| (*name, value.trim()))
            .collect();
        for rule in &self.rules {
            if rule.selector.matches(element) {
                list.extend(rule.declarations.iter().copied());
            }
        }
        if let Some(style) = element.attribute("style") {
            list.extend(inline_declarations(style));
        }
        list
    }

    fn length(&self, element: &Element<'_>, name: &str, axis: Axis, fallback: Length) -> f64 {
        self.resolve(
            element.attribute(name).and_then(length).unwrap_or(fallback),
            axis,
        )
    }

    fn lookup(&self, id: &str) -> Option<(usize, &Element<'src>)> {
        let index = *self.ids.get(id)?;
        Some((index, self.elements.get(index)?))
    }

    fn resolve(&self, length: Length, axis: Axis) -> f64 {
        match length {
            Length::Absolute(value) => value,
            Length::Percent(fraction) => {
                let [width, height] = self.viewport;
                fraction
                    * match axis {
                        Axis::Diagonal => f64::midpoint(width * width, height * height).sqrt(),
                        Axis::Horizontal => width,
                        Axis::Vertical => height,
                    }
            }
        }
    }
}

#[derive(Debug)]
struct Element<'src> {
    attributes: Vec<(&'src str, Cow<'src, str>)>,
    children: Vec<usize>,
    name: &'src str,
    qualified: &'src str,
    text: Vec<&'src str>,
}

impl Element<'_> {
    fn attribute(&self, name: &str) -> Option<&str> {
        self.attributes
            .iter()
            .find(|(key, _)| *key == name)
            .map(|(_, value)| value.as_ref())
    }

    fn href(&self) -> Option<&str> {
        self.attribute("href")
            .or_else(|| self.attribute("xlink:href"))
            .and_then(|value| value.trim().strip_prefix('#'))
    }
}

#[derive(Clone, Copy, Debug)]
enum Length {
    Absolute(f64),
    Percent(f64),
}

#[derive(Clone, Copy, Debug)]
struct Local<'doc> {
    clip: Option<&'doc str>,
    display: bool,
    opacity: f64,
    unsupported: u8,
}

impl Local<'_> {
    #[inline(never)]
    const fn check_supported(self) -> Result<(), SvgError> {
        if self.unsupported & FLAG_MASK != 0 {
            return Err(SvgError::Unsupported(UnsupportedFeature::Mask));
        }
        if self.unsupported & FLAG_FILTER != 0 {
            return Err(SvgError::Unsupported(UnsupportedFeature::Filter));
        }
        if self.unsupported & (FLAG_MARKER | FLAG_MARKER_END | FLAG_MARKER_MID | FLAG_MARKER_START)
            != 0
        {
            return Err(SvgError::Unsupported(UnsupportedFeature::Marker));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Outline {
    Closed,
    Open,
}

#[derive(Clone, Copy, Debug)]
enum Paint<'doc> {
    Absent,
    Color(u32),
    Current,
    Server(&'doc str, Option<u32>),
}

#[derive(Debug, Default)]
struct PathBuilder {
    control: Option<[f64; 2]>,
    current: [f64; 2],
    quad: Option<[f64; 2]>,
    segments: Vec<Segment>,
    start: [f64; 2],
}

impl PathBuilder {
    fn arc(&mut self, radii: [f64; 2], angle: f64, flags: [bool; 2], end: [f64; 2]) {
        let [x1, y1] = self.current;
        let [x2, y2] = end;
        if (x1 - x2).abs() < 1e-12_f64 && (y1 - y2).abs() < 1e-12_f64 {
            return;
        }
        let [mut rx, mut ry] = radii.map(f64::abs);
        if rx < 1e-12_f64 || ry < 1e-12_f64 {
            self.line(end);
            return;
        }
        let [large, sweep] = flags;
        let (sin, cos) = angle.to_radians().sin_cos();
        let half_x = (x1 - x2) / 2.0_f64;
        let half_y = (y1 - y2) / 2.0_f64;
        let px = cos * half_x + sin * half_y;
        let py = -sin * half_x + cos * half_y;
        let lambda = (px * px) / (rx * rx) + (py * py) / (ry * ry);
        if lambda > 1.0_f64 {
            let root = lambda.sqrt();
            rx *= root;
            ry *= root;
        }
        let numerator = rx * rx * ry * ry - rx * rx * py * py - ry * ry * px * px;
        let denominator = rx * rx * py * py + ry * ry * px * px;
        let magnitude = (numerator / denominator).max(0.0_f64).sqrt();
        let coefficient = if large == sweep {
            -magnitude
        } else {
            magnitude
        };
        let center_x = coefficient * rx * py / ry;
        let center_y = -coefficient * ry * px / rx;
        let cx = cos * center_x - sin * center_y + f64::midpoint(x1, x2);
        let cy = sin * center_x + cos * center_y + f64::midpoint(y1, y2);
        let theta = ((py - center_y) / ry).atan2((px - center_x) / rx);
        let mut delta = ((-py - center_y) / ry).atan2((-px - center_x) / rx) - theta;
        if sweep && delta < 0.0_f64 {
            delta += TAU;
        } else if !sweep && delta > 0.0_f64 {
            delta -= TAU;
        }
        let parts = (1_u8..4)
            .find(|&count| delta.abs() <= FRAC_PI_2 * f64::from(count) + 1e-9_f64)
            .unwrap_or(4);
        let step = delta / f64::from(parts);
        let tangent = 4.0_f64 / 3.0_f64 * (step / 4.0_f64).tan();
        let point = |at: f64| {
            let (sine, cosine) = at.sin_cos();
            [
                cx + rx * cos * cosine - ry * sin * sine,
                cy + rx * sin * cosine + ry * cos * sine,
            ]
        };
        let derivative = |at: f64| {
            let (sine, cosine) = at.sin_cos();
            [
                -rx * cos * sine - ry * sin * cosine,
                -rx * sin * sine + ry * cos * cosine,
            ]
        };
        for index in 0..parts {
            let from = theta + step * f64::from(index);
            let to = from + step;
            let [ax, ay] = point(from);
            let [dx, dy] = derivative(from);
            let [bx, by] = point(to);
            let [ex, ey] = derivative(to);
            let target = if index.saturating_add(1) == parts {
                end
            } else {
                [bx, by]
            };
            self.cubic(
                [ax + tangent * dx, ay + tangent * dy],
                [bx - tangent * ex, by - tangent * ey],
                target,
            );
        }
    }

    fn command(&mut self, letter: u8, scanner: &mut Scanner<'_>) -> Option<()> {
        let [origin_x, origin_y] = if letter.is_ascii_lowercase() {
            self.current
        } else {
            [0.0_f64, 0.0_f64]
        };
        let point = |source: &mut Scanner<'_>| -> Option<[f64; 2]> {
            Some([source.number()? + origin_x, source.number()? + origin_y])
        };
        let [current_x, current_y] = self.current;
        let mut control = None;
        let mut quad = None;
        match letter.to_ascii_uppercase() {
            b'A' => {
                let radii = [scanner.number()?, scanner.number()?];
                let angle = scanner.number()?;
                let flags = [scanner.flag()?, scanner.flag()?];
                let end = point(scanner)?;
                self.arc(radii, angle, flags, end);
            }
            b'C' => {
                let first = point(scanner)?;
                let second = point(scanner)?;
                let end = point(scanner)?;
                self.cubic(first, second, end);
                control = Some(second);
            }
            b'H' => self.line([scanner.number()? + origin_x, current_y]),
            b'L' => self.line(point(scanner)?),
            b'M' => {
                let target = point(scanner)?;
                self.segments.push(Segment::Move(target));
                self.current = target;
                self.start = target;
            }
            b'Q' => {
                let middle = point(scanner)?;
                let end = point(scanner)?;
                self.quadratic(middle, end);
                quad = Some(middle);
            }
            b'S' => {
                let first = reflect(self.control, self.current);
                let second = point(scanner)?;
                let end = point(scanner)?;
                self.cubic(first, second, end);
                control = Some(second);
            }
            b'T' => {
                let middle = reflect(self.quad, self.current);
                let end = point(scanner)?;
                self.quadratic(middle, end);
                quad = Some(middle);
            }
            b'V' => self.line([current_x, scanner.number()? + origin_y]),
            b'Z' => {
                self.segments.push(Segment::Close);
                self.current = self.start;
            }
            _ => return None,
        }
        self.control = control;
        self.quad = quad;
        Some(())
    }

    fn cubic(&mut self, first: [f64; 2], second: [f64; 2], end: [f64; 2]) {
        let [x1, y1] = first;
        let [x2, y2] = second;
        let [x, y] = end;
        self.segments.push(Segment::Cubic([x1, y1, x2, y2, x, y]));
        self.current = end;
    }

    fn line(&mut self, end: [f64; 2]) {
        self.segments.push(Segment::Line(end));
        self.current = end;
    }

    fn quadratic(&mut self, middle: [f64; 2], end: [f64; 2]) {
        let [x0, y0] = self.current;
        let [qx, qy] = middle;
        let [x, y] = end;
        let ratio = 2.0_f64 / 3.0_f64;
        self.cubic(
            [x0 + ratio * (qx - x0), y0 + ratio * (qy - y0)],
            [x + ratio * (qx - x), y + ratio * (qy - y)],
            end,
        );
    }
}

#[derive(Debug)]
struct Renderer<'doc, 'src> {
    chain: Vec<usize>,
    document: &'doc Document<'src>,
    gradients: usize,
    output: Vec<Shape>,
    segments: usize,
    visits: usize,
}

impl<'doc, 'src> Renderer<'doc, 'src> {
    fn bounds(&self, start: usize) -> Option<[f64; 4]> {
        self.output
            .get(start..)?
            .iter()
            .fold(None, |bounds, shape| merge(bounds, extent(shape, IDENTITY)))
    }

    fn clip_path(
        &mut self,
        id: &str,
        start: usize,
    ) -> Result<Option<(Vec<Segment>, bool)>, SvgError> {
        let document = self.document;
        let Some((_, element)) = document
            .lookup(id)
            .filter(|&(_, element)| element.name == "clipPath")
        else {
            return Ok(None);
        };
        let (state, _) = computed(document, element, &State::initial());
        let mut matrix = element_transform(element);
        if element.attribute("clipPathUnits").map(str::trim) == Some("objectBoundingBox") {
            let Some([left, top, right, bottom]) = self.bounds(start) else {
                return Ok(Some((Vec::new(), false)));
            };
            matrix = concat(
                matrix,
                [right - left, 0.0_f64, 0.0_f64, bottom - top, left, top],
            );
        }
        let mut segments = Vec::new();
        let mut even_odd = None;
        for &index in &element.children {
            let Some(child) = document.elements.get(index) else {
                continue;
            };
            let (child_state, local) = computed(document, child, &state);
            if !local.display || !child_state.visible {
                continue;
            }
            let (shape, placement) = if child.name == "use" {
                let Some((_, target)) = child.href().and_then(|target| document.lookup(target))
                else {
                    continue;
                };
                let offset = [
                    1.0_f64,
                    0.0_f64,
                    0.0_f64,
                    1.0_f64,
                    document.length(child, "x", Axis::Horizontal, Length::Absolute(0.0_f64)),
                    document.length(child, "y", Axis::Vertical, Length::Absolute(0.0_f64)),
                ];
                (target, concat(offset, element_transform(child)))
            } else {
                (child, IDENTITY)
            };
            if matches!(shape.name, "text" | "textPath" | "tspan") {
                return Err(SvgError::Text);
            }
            if !is_shape(shape.name) {
                continue;
            }
            let full = concat(concat(element_transform(shape), placement), matrix);
            segments.extend(transformed(&geometry(document, shape)?, full));
            if even_odd.is_none() {
                even_odd = Some(child_state.clip_even_odd);
            }
            self.count(segments.len())?;
        }
        Ok(Some((segments, even_odd.unwrap_or(false))))
    }

    const fn count(&mut self, amount: usize) -> Result<(), SvgError> {
        self.segments = self.segments.saturating_add(amount);
        if self.segments > MAX_SEGMENTS {
            return Err(SvgError::PathLimit);
        }
        Ok(())
    }

    fn gradient(&mut self, id: &str, bounds: Option<[f64; 4]>) -> Result<Resolved, SvgError> {
        let document = self.document;
        let mut chain: Vec<&Element<'src>> = Vec::new();
        let mut next = Some(id);
        while let Some(current) = next {
            let Some((_, element)) = document.lookup(current) else {
                break;
            };
            if !matches!(element.name, "linearGradient" | "radialGradient")
                || chain.len() >= MAX_USE_DEPTH
                || chain.iter().any(|seen| ptr::eq(*seen, element))
            {
                break;
            }
            chain.push(element);
            next = element.href();
        }
        let Some(&head) = chain.first() else {
            return Ok(Resolved::Missing);
        };
        let attribute = |name: &str| chain.iter().find_map(|element| element.attribute(name));
        let stops = chain
            .iter()
            .find(|element| {
                element.children.iter().any(|&child| {
                    document
                        .elements
                        .get(child)
                        .is_some_and(|stop| stop.name == "stop")
                })
            })
            .map_or_else(Vec::new, |element| gradient_stops(document, element));
        let last = match stops.as_slice() {
            [] => return Ok(Resolved::Paint(None)),
            [single] => return Ok(Resolved::Paint(Some(Source::Solid(single.color)))),
            [.., last] => last.color,
        };
        let bounding = attribute("gradientUnits").map(str::trim) != Some("userSpaceOnUse");
        let base = if bounding {
            match bounds {
                Some([left, top, right, bottom])
                    if right - left > 1e-9_f64 && bottom - top > 1e-9_f64 =>
                {
                    [right - left, 0.0_f64, 0.0_f64, bottom - top, left, top]
                }
                Some(_) | None => return Ok(Resolved::Paint(None)),
            }
        } else {
            IDENTITY
        };
        let coordinate = |name: &str, fallback: f64, axis: Axis| match attribute(name)
            .and_then(length)
            .unwrap_or(Length::Percent(fallback))
        {
            Length::Percent(fraction) if bounding => fraction,
            other @ (Length::Absolute(_) | Length::Percent(_)) => document.resolve(other, axis),
        };
        let geometry = if head.name == "radialGradient" {
            let cx = coordinate("cx", 0.5_f64, Axis::Horizontal);
            let cy = coordinate("cy", 0.5_f64, Axis::Vertical);
            let radius = coordinate("r", 0.5_f64, Axis::Diagonal);
            if radius <= 0.0_f64 {
                return Ok(Resolved::Paint(Some(Source::Solid(last))));
            }
            let fx = attribute("fx").map_or(cx, |_| coordinate("fx", 0.5_f64, Axis::Horizontal));
            let fy = attribute("fy").map_or(cy, |_| coordinate("fy", 0.5_f64, Axis::Vertical));
            [cx, cy, radius, fx, fy, 0.0_f64]
        } else {
            [
                coordinate("x1", 0.0_f64, Axis::Horizontal),
                coordinate("y1", 0.0_f64, Axis::Vertical),
                coordinate("x2", 1.0_f64, Axis::Horizontal),
                coordinate("y2", 0.0_f64, Axis::Vertical),
                0.0_f64,
                0.0_f64,
            ]
        };
        let transform = concat(
            attribute("gradientTransform")
                .and_then(transform)
                .unwrap_or(IDENTITY),
            base,
        );
        if !geometry
            .iter()
            .chain(&transform)
            .all(|value| value.is_finite())
        {
            return Err(SvgError::Number);
        }
        if self.gradients >= MAX_GRADIENTS {
            return Err(SvgError::GradientLimit);
        }
        self.gradients = self.gradients.saturating_add(1);
        Ok(Resolved::Paint(Some(Source::Gradient(Box::new(
            Gradient {
                coords: geometry,
                matrix: Some(transform),
                radial: head.name == "radialGradient",
                stops,
                user: true,
            },
        )))))
    }

    fn group(
        &mut self,
        element: &'doc Element<'src>,
        parent: &State<'doc>,
        depth: usize,
        frame: ([f64; 6], Option<Vec<Segment>>),
        children: &[usize],
    ) -> Result<(), SvgError> {
        let (state, local) = computed(self.document, element, parent);
        if !local.display {
            return Ok(());
        }
        local.check_supported()?;
        let (extra, viewport) = frame;
        let start = self.output.len();
        let next = depth.saturating_add(1);
        for &child in children {
            self.render(child, &state, next)?;
        }
        self.wrap(
            start,
            concat(extra, element_transform(element)),
            viewport,
            local.clip,
        )
    }

    fn paint(
        &mut self,
        paint: Paint<'_>,
        color: u32,
        bounds: Option<[f64; 4]>,
    ) -> Result<Option<Source>, SvgError> {
        Ok(match paint {
            Paint::Absent => None,
            Paint::Color(rgb) => Some(Source::Solid(rgb)),
            Paint::Current => Some(Source::Solid(color)),
            Paint::Server(id, fallback) => match self.gradient(id, bounds)? {
                Resolved::Missing => fallback.map(Source::Solid),
                Resolved::Paint(fill) => fill,
            },
        })
    }

    fn render(&mut self, index: usize, parent: &State<'doc>, depth: usize) -> Result<(), SvgError> {
        self.visits = self.visits.saturating_add(1);
        if self.visits > MAX_EXPANDED {
            return Err(SvgError::ElementLimit);
        }
        if depth > MAX_RENDER_DEPTH {
            return Err(SvgError::Depth);
        }
        let document = self.document;
        let Some(element) = document.elements.get(index) else {
            return Ok(());
        };
        match element.name {
            "a" | "g" | "switch" => {
                self.group(element, parent, depth, (IDENTITY, None), &element.children)
            }
            "image" => Err(SvgError::Unsupported(UnsupportedFeature::Image)),
            "svg" => {
                let size = [
                    document.length(element, "width", Axis::Horizontal, Length::Percent(1.0_f64)),
                    document.length(element, "height", Axis::Vertical, Length::Percent(1.0_f64)),
                ];
                let Some((matrix, clip)) = viewport(element, size) else {
                    return Ok(());
                };
                let offset = [
                    1.0_f64,
                    0.0_f64,
                    0.0_f64,
                    1.0_f64,
                    document.length(element, "x", Axis::Horizontal, Length::Absolute(0.0_f64)),
                    document.length(element, "y", Axis::Vertical, Length::Absolute(0.0_f64)),
                ];
                self.group(
                    element,
                    parent,
                    depth,
                    (concat(matrix, offset), Some(clip)),
                    &element.children,
                )
            }
            "text" | "textPath" | "tspan" => Err(SvgError::Text),
            "use" => self.reuse(element, parent, depth),
            name if is_shape(name) => self.shape(element, parent),
            _ => Ok(()),
        }
    }

    fn reuse(
        &mut self,
        element: &'doc Element<'src>,
        parent: &State<'doc>,
        depth: usize,
    ) -> Result<(), SvgError> {
        let document = self.document;
        let Some((target, referenced)) = element.href().and_then(|id| document.lookup(id)) else {
            return Ok(());
        };
        if self.chain.contains(&target) || self.chain.len() >= MAX_USE_DEPTH {
            return Err(SvgError::Reference);
        }
        let (state, local) = computed(document, element, parent);
        if !local.display {
            return Ok(());
        }
        local.check_supported()?;
        let offset = [
            1.0_f64,
            0.0_f64,
            0.0_f64,
            1.0_f64,
            document.length(element, "x", Axis::Horizontal, Length::Absolute(0.0_f64)),
            document.length(element, "y", Axis::Vertical, Length::Absolute(0.0_f64)),
        ];
        let start = self.output.len();
        let before = self.chain.len();
        self.chain.push(target);
        let next = depth.saturating_add(1);
        let result = if referenced.name == "symbol" {
            let size = [
                document.length(element, "width", Axis::Horizontal, Length::Percent(1.0_f64)),
                document.length(element, "height", Axis::Vertical, Length::Percent(1.0_f64)),
            ];
            match viewport(referenced, size) {
                Some((matrix, clip)) => self.group(
                    referenced,
                    &state,
                    next,
                    (matrix, Some(clip)),
                    &referenced.children,
                ),
                None => Ok(()),
            }
        } else {
            self.render(target, &state, next)
        };
        self.chain.truncate(before);
        result?;
        self.wrap(
            start,
            concat(offset, element_transform(element)),
            None,
            local.clip,
        )
    }

    fn shape(
        &mut self,
        element: &'doc Element<'src>,
        parent: &State<'doc>,
    ) -> Result<(), SvgError> {
        let document = self.document;
        let (state, local) = computed(document, element, parent);
        if !local.display || !state.visible {
            return Ok(());
        }
        local.check_supported()?;
        let segments = geometry(document, element)?;
        if segments.len() < 2 {
            return Ok(());
        }
        self.count(segments.len())?;
        if !finite(&segments) {
            return Err(SvgError::Number);
        }
        let bounds = bbox(&segments);
        let fill = if element.name == "line" {
            None
        } else {
            self.paint(state.fill, state.color, bounds)?
                .map(|source| Tint {
                    opacity: state.fill_opacity * state.alpha,
                    source,
                })
        };
        let stroke = if state.stroke_width > 0.0_f64 {
            self.paint(state.stroke, state.color, bounds)?
                .map(|source| Stroke {
                    cap: state.cap,
                    join: state.join,
                    miter: state.miter,
                    tint: Tint {
                        opacity: state.stroke_opacity * state.alpha,
                        source,
                    },
                    width: state.stroke_width,
                })
        } else {
            None
        };
        if fill.is_none() && stroke.is_none() {
            return Ok(());
        }
        let start = self.output.len();
        let dash = if stroke.is_some() {
            state.dash.clone()
        } else {
            Vec::new()
        };
        self.output.push(Shape::Path(
            Box::new(Brush {
                blend: 0,
                dash,
                even_odd: state.even_odd,
                fill,
                phase: 0.0_f64,
                stroke,
            }),
            segments,
        ));
        self.wrap(start, element_transform(element), None, local.clip)
    }

    fn wrap(
        &mut self,
        start: usize,
        transform: [f64; 6],
        viewport: Option<Vec<Segment>>,
        clip: Option<&str>,
    ) -> Result<(), SvgError> {
        if self.output.len() <= start {
            return Ok(());
        }
        let referenced = match clip {
            Some(id) => self.clip_path(id, start)?,
            None => None,
        };
        if referenced
            .as_ref()
            .is_some_and(|(segments, _)| segments.is_empty())
        {
            self.output.truncate(start);
            return Ok(());
        }
        let (outer, inner) = match viewport {
            Some(segments) => (Some((segments, false)), referenced),
            None => (referenced, None),
        };
        let clips_finite = [&outer, &inner]
            .into_iter()
            .flatten()
            .all(|(segments, _)| finite(segments));
        if !clips_finite || !transform.iter().all(|value| value.is_finite()) {
            return Err(SvgError::Number);
        }
        if is_identity(transform) && outer.is_none() {
            return Ok(());
        }
        let mut shapes = self.output.split_off(start);
        if let Some((segments, even_odd)) = inner {
            shapes = vec![Shape::Group(Box::new(Group {
                clip: Some(Clip { even_odd, segments }),
                matrix: None,
                opacity: 1.0_f64,
                shapes,
            }))];
        }
        self.output.push(Shape::Group(Box::new(Group {
            clip: outer.map(|(segments, even_odd)| Clip { even_odd, segments }),
            matrix: Some(transform),
            opacity: 1.0_f64,
            shapes,
        })));
        Ok(())
    }
}

#[derive(Debug)]
enum Resolved {
    Missing,
    Paint(Option<Source>),
}

#[derive(Debug)]
struct Rule<'src> {
    declarations: Vec<(&'src str, &'src str)>,
    selector: Selector<'src>,
}

#[derive(Clone, Copy, Debug)]
struct Scanner<'src> {
    position: usize,
    text: &'src str,
}

impl<'src> Scanner<'src> {
    const fn advance(&mut self, count: usize) {
        self.position = self.position.saturating_add(count);
    }

    fn digits(&mut self) -> usize {
        let count = self
            .rest()
            .iter()
            .take_while(|byte| byte.is_ascii_digit())
            .count();
        self.advance(count);
        count
    }

    fn done(&mut self) -> bool {
        self.separators();
        self.peek().is_none()
    }

    fn flag(&mut self) -> Option<bool> {
        self.separators();
        let value = match self.peek()? {
            b'0' => false,
            b'1' => true,
            _ => return None,
        };
        self.advance(1);
        Some(value)
    }

    fn number(&mut self) -> Option<f64> {
        self.separators();
        let start = self.position;
        if matches!(self.peek(), Some(b'+' | b'-')) {
            self.advance(1);
        }
        let integer = self.digits();
        let fraction = if self.peek() == Some(b'.') {
            self.advance(1);
            self.digits()
        } else {
            0
        };
        if integer == 0 && fraction == 0 {
            return None;
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            let mark = self.position;
            self.advance(1);
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.advance(1);
            }
            if self.digits() == 0 {
                self.position = mark;
            }
        }
        let value = decimal(self.text.get(start..self.position)?)?;
        (value.is_finite() && value.abs() <= MAX_NUMBER).then_some(value)
    }

    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.position).copied()
    }

    fn rest(&self) -> &'src [u8] {
        self.text
            .as_bytes()
            .get(self.position..)
            .unwrap_or_default()
    }

    fn separators(&mut self) {
        let count = self
            .rest()
            .iter()
            .take_while(|&&byte| byte.is_ascii_whitespace() || byte == b',')
            .count();
        self.advance(count);
    }

    fn tail(&self) -> &'src str {
        self.text.get(self.position..).unwrap_or_default()
    }

    fn word(&mut self) -> &'src str {
        let start = self.position;
        let count = self
            .rest()
            .iter()
            .take_while(|byte| byte.is_ascii_alphabetic())
            .count();
        self.advance(count);
        self.text.get(start..self.position).unwrap_or_default()
    }
}

#[derive(Clone, Copy, Debug)]
enum Selector<'src> {
    Class(&'src str),
    Id(&'src str),
    Tag(&'src str),
    Universal,
}

impl Selector<'_> {
    fn matches(&self, element: &Element<'_>) -> bool {
        match *self {
            Self::Class(name) => element
                .attribute("class")
                .is_some_and(|classes| classes.split_ascii_whitespace().any(|class| class == name)),
            Self::Id(name) => element.attribute("id").is_some_and(|id| id.trim() == name),
            Self::Tag(name) => element.name == name,
            Self::Universal => true,
        }
    }

    const fn specificity(&self) -> u8 {
        match *self {
            Self::Class(_) => 2,
            Self::Id(_) => 3,
            Self::Tag(_) => 1,
            Self::Universal => 0,
        }
    }
}

#[derive(Clone, Debug)]
struct State<'doc> {
    alpha: f64,
    cap: u8,
    clip_even_odd: bool,
    color: u32,
    dash: Vec<f64>,
    even_odd: bool,
    fill: Paint<'doc>,
    fill_opacity: f64,
    join: u8,
    miter: f64,
    stroke: Paint<'doc>,
    stroke_opacity: f64,
    stroke_width: f64,
    visible: bool,
}

impl State<'_> {
    const fn initial() -> Self {
        Self {
            alpha: 1.0_f64,
            cap: 0,
            clip_even_odd: false,
            color: 0,
            dash: Vec::new(),
            even_odd: false,
            fill: Paint::Color(0),
            fill_opacity: 1.0_f64,
            join: 0,
            miter: 4.0_f64,
            stroke: Paint::Absent,
            stroke_opacity: 1.0_f64,
            stroke_width: 1.0_f64,
            visible: true,
        }
    }
}

#[derive(Debug)]
struct Xml<'src> {
    elements: Vec<Element<'src>>,
    position: usize,
    root: Option<usize>,
    source: &'src str,
    stack: Vec<usize>,
}

impl<'src> Xml<'src> {
    const fn advance(&mut self, count: usize) {
        self.position = self.position.saturating_add(count);
    }

    fn attribute(&mut self) -> Result<(&'src str, Cow<'src, str>), SvgError> {
        let name = self.name()?;
        self.spaces();
        self.expect(b'=')?;
        self.spaces();
        let quote = self
            .peek()
            .filter(|byte| matches!(byte, b'"' | b'\''))
            .ok_or(SvgError::Malformed)?;
        self.advance(1);
        let length = self
            .rest()
            .iter()
            .position(|&byte| byte == quote)
            .ok_or(SvgError::Malformed)?;
        let raw = self.slice(length)?;
        self.advance(length.saturating_add(1));
        if raw.contains('<') {
            return Err(SvgError::Malformed);
        }
        Ok((name, decode(raw)?))
    }

    fn close(&mut self) -> Result<(), SvgError> {
        self.advance(2);
        let name = self.name()?;
        self.spaces();
        self.expect(b'>')?;
        let index = self.stack.pop().ok_or(SvgError::Malformed)?;
        match self.elements.get(index) {
            Some(open) if open.qualified == name => Ok(()),
            Some(_) | None => Err(SvgError::Malformed),
        }
    }

    fn doctype(&mut self) -> Result<(), SvgError> {
        if self.root.is_some() {
            return Err(SvgError::Malformed);
        }
        let rest = self.rest();
        let mut subset = false;
        let mut terminator = None;
        for (offset, &byte) in rest.iter().enumerate() {
            match byte {
                b'[' => subset = true,
                b']' => subset = false,
                b'>' if !subset => {
                    terminator = Some(offset);
                    break;
                }
                _ => {}
            }
        }
        let close = terminator.ok_or(SvgError::Malformed)?;
        let declaration = rest.get(..close).ok_or(SvgError::Malformed)?;
        if find(declaration, b"<!ENTITY").is_some() {
            return Err(SvgError::Entity);
        }
        self.advance(close.saturating_add(1));
        Ok(())
    }

    fn expect(&mut self, byte: u8) -> Result<(), SvgError> {
        if self.peek() != Some(byte) {
            return Err(SvgError::Malformed);
        }
        self.advance(1);
        Ok(())
    }

    fn name(&mut self) -> Result<&'src str, SvgError> {
        let length = self
            .rest()
            .iter()
            .take_while(|&&byte| {
                byte.is_ascii_alphanumeric()
                    || matches!(byte, b'_' | b'-' | b'.' | b':')
                    || byte >= 0x80
            })
            .count();
        if length == 0 {
            return Err(SvgError::Malformed);
        }
        let name = self.slice(length)?;
        self.advance(length);
        Ok(name)
    }

    fn open(&mut self) -> Result<(), SvgError> {
        self.advance(1);
        let qualified = self.name()?;
        let mut attributes = Vec::new();
        let closed = loop {
            self.spaces();
            match self.peek() {
                Some(b'/') => {
                    self.advance(1);
                    self.expect(b'>')?;
                    break true;
                }
                Some(b'>') => {
                    self.advance(1);
                    break false;
                }
                Some(_) => attributes.push(self.attribute()?),
                None => return Err(SvgError::Malformed),
            }
        };
        if self.elements.len() >= MAX_ELEMENTS {
            return Err(SvgError::ElementLimit);
        }
        if self.stack.len() >= MAX_DEPTH {
            return Err(SvgError::Depth);
        }
        let index = self.elements.len();
        if let Some(&parent) = self.stack.last() {
            self.elements
                .get_mut(parent)
                .ok_or(SvgError::Malformed)?
                .children
                .push(index);
        } else if self.root.replace(index).is_some() {
            return Err(SvgError::Malformed);
        }
        self.elements.push(Element {
            attributes,
            children: Vec::new(),
            name: local_name(qualified),
            qualified,
            text: Vec::new(),
        });
        if !closed {
            self.stack.push(index);
        }
        Ok(())
    }

    fn parse(source: &'src str) -> Result<(Vec<Element<'src>>, usize), SvgError> {
        let mut xml = Self {
            elements: Vec::new(),
            position: 0,
            root: None,
            source,
            stack: Vec::new(),
        };
        while xml.peek().is_some() {
            xml.step()?;
        }
        if !xml.stack.is_empty() {
            return Err(SvgError::Malformed);
        }
        let root = xml.root.ok_or(SvgError::MissingRoot)?;
        Ok((xml.elements, root))
    }

    fn peek(&self) -> Option<u8> {
        self.source.as_bytes().get(self.position).copied()
    }

    fn rest(&self) -> &'src [u8] {
        self.source
            .as_bytes()
            .get(self.position..)
            .unwrap_or_default()
    }

    fn section(&mut self, open: usize, terminator: &[u8]) -> Result<&'src str, SvgError> {
        let rest = self.rest().get(open..).ok_or(SvgError::Malformed)?;
        let length = find(rest, terminator).ok_or(SvgError::Malformed)?;
        self.advance(open);
        let content = self.slice(length)?;
        self.advance(length.saturating_add(terminator.len()));
        Ok(content)
    }

    fn slice(&self, length: usize) -> Result<&'src str, SvgError> {
        let end = self
            .position
            .checked_add(length)
            .ok_or(SvgError::Malformed)?;
        self.source
            .get(self.position..end)
            .ok_or(SvgError::Malformed)
    }

    fn spaces(&mut self) {
        let count = self
            .rest()
            .iter()
            .take_while(|byte| byte.is_ascii_whitespace())
            .count();
        self.advance(count);
    }

    fn step(&mut self) -> Result<(), SvgError> {
        let rest = self.rest();
        if rest.starts_with(b"<!--") {
            self.section(4, b"-->").map(|_| ())
        } else if rest.starts_with(b"<![CDATA[") {
            let content = self.section(9, b"]]>")?;
            self.text(content)
        } else if rest.starts_with(b"<!DOCTYPE") {
            self.doctype()
        } else if rest.starts_with(b"<?") {
            self.section(2, b"?>").map(|_| ())
        } else if rest.starts_with(b"</") {
            self.close()
        } else if rest.starts_with(b"<!") {
            Err(SvgError::Malformed)
        } else if rest.starts_with(b"<") {
            self.open()
        } else {
            let length = rest
                .iter()
                .position(|&byte| byte == b'<')
                .unwrap_or(rest.len());
            let content = self.slice(length)?;
            self.advance(length);
            self.text(content)
        }
    }

    fn text(&mut self, content: &'src str) -> Result<(), SvgError> {
        match self.stack.last() {
            Some(&index) => {
                if let Some(element) = self.elements.get_mut(index)
                    && element.name == "style"
                {
                    element.text.push(content);
                }
                Ok(())
            }
            None if content.trim().is_empty() => Ok(()),
            None => Err(SvgError::Malformed),
        }
    }
}

pub(crate) fn parse(source: &[u8]) -> Result<Drawing, SvgError> {
    if source.len() > MAX_SOURCE {
        return Err(SvgError::SourceLimit);
    }
    let text = str::from_utf8(source).ok().ok_or(SvgError::Encoding)?;
    let body = text.strip_prefix('\u{feff}').unwrap_or(text);
    let (elements, root) = Xml::parse(body)?;
    let root_element = elements.get(root).ok_or(SvgError::MissingRoot)?;
    if root_element.name != "svg" {
        return Err(SvgError::MissingRoot);
    }
    for element in &elements {
        if let Some(error) = unsupported_element(element.name) {
            return Err(error);
        }
    }
    let size = size(root_element)?;
    let viewport_size = root_element
        .attribute("viewBox")
        .and_then(view_box)
        .map_or(size, |[_, _, width, height]| [width, height]);
    let mut parsed = Vec::new();
    for element in elements.iter().filter(|element| element.name == "style") {
        for &chunk in &element.text {
            stylesheet(chunk, &mut parsed)?;
        }
    }
    let mut levels: [Vec<Rule<'_>>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    for rule in parsed {
        if let Some(level) = levels.get_mut(usize::from(rule.selector.specificity())) {
            level.push(rule);
        }
    }
    let rules: Vec<Rule<'_>> = levels.into_iter().flatten().collect();
    let mut ids = BTreeMap::new();
    for (index, element) in elements.iter().enumerate() {
        if let Some(id) = element.attribute("id") {
            let _first: &mut usize = ids.entry(id.trim().to_owned()).or_insert(index);
        }
    }
    let document = Document {
        elements,
        ids,
        rules,
        viewport: viewport_size,
    };
    let element = document.elements.get(root).ok_or(SvgError::MissingRoot)?;
    let (matrix, clip) = viewport(element, size).ok_or(SvgError::Size)?;
    let [width, height] = size;
    let mut renderer = Renderer {
        chain: Vec::new(),
        document: &document,
        gradients: 0,
        output: Vec::new(),
        segments: 0,
        visits: 0,
    };
    renderer.group(
        element,
        &State::initial(),
        0,
        (matrix, Some(clip)),
        &element.children,
    )?;
    Ok(canvas(width, height, renderer.output))
}

fn apply<'doc>(
    document: &Document<'_>,
    state: &mut State<'doc>,
    local: &mut Local<'doc>,
    name: &str,
    value: &'doc str,
) {
    match name {
        "clip-path" => {
            if value == "none" {
                local.clip = None;
            } else if let Some(id) = url(value) {
                local.clip = Some(id);
            }
        }
        "clip-rule" | "fill-rule" => {
            let rule = match value {
                "evenodd" => Some(true),
                "nonzero" => Some(false),
                _ => None,
            };
            if let Some(even_odd) = rule {
                if name == "fill-rule" {
                    state.even_odd = even_odd;
                } else {
                    state.clip_even_odd = even_odd;
                }
            }
        }
        "color" => state.color = color(value).unwrap_or(state.color),
        "display" => local.display = value != "none",
        "fill" => state.fill = paint(value).unwrap_or(state.fill),
        "fill-opacity" => state.fill_opacity = opacity(value).unwrap_or(state.fill_opacity),
        "filter" => set_flag(&mut local.unsupported, FLAG_FILTER, value),
        "marker" => set_flag(&mut local.unsupported, FLAG_MARKER, value),
        "marker-end" => set_flag(&mut local.unsupported, FLAG_MARKER_END, value),
        "marker-mid" => set_flag(&mut local.unsupported, FLAG_MARKER_MID, value),
        "marker-start" => set_flag(&mut local.unsupported, FLAG_MARKER_START, value),
        "mask" => set_flag(&mut local.unsupported, FLAG_MASK, value),
        "opacity" => local.opacity = opacity(value).unwrap_or(local.opacity),
        "stroke" => state.stroke = paint(value).unwrap_or(state.stroke),
        "stroke-opacity" => state.stroke_opacity = opacity(value).unwrap_or(state.stroke_opacity),
        "visibility" => {
            state.visible = match value {
                "collapse" | "hidden" => false,
                "visible" => true,
                _ => state.visible,
            };
        }
        _ => apply_stroke(document, state, name, value),
    }
}

fn apply_stroke(document: &Document<'_>, state: &mut State<'_>, name: &str, value: &str) {
    match name {
        "stroke-dasharray" => {
            if let Some(dash) = dashes(document, value) {
                state.dash = dash;
            }
        }
        "stroke-linecap" => {
            state.cap = match value {
                "butt" => 0,
                "round" => 1,
                "square" => 2,
                _ => state.cap,
            };
        }
        "stroke-linejoin" => {
            state.join = match value {
                "arcs" | "miter" | "miter-clip" => 0,
                "round" => 1,
                "bevel" => 2,
                _ => state.join,
            };
        }
        "stroke-miterlimit" => {
            if let Some(limit) =
                decimal(value).filter(|limit| limit.is_finite() && *limit >= 1.0_f64)
            {
                state.miter = limit;
            }
        }
        "stroke-width" => {
            if let Some(width) = length(value)
                .map(|width| document.resolve(width, Axis::Diagonal))
                .filter(|width| width.is_finite() && *width >= 0.0_f64)
            {
                state.stroke_width = width;
            }
        }
        _ => {}
    }
}

fn bbox(segments: &[Segment]) -> Option<[f64; 4]> {
    let mut bounds = None;
    let mut include = |[x, y]: [f64; 2]| {
        bounds = merge(bounds, Some([x, y, x, y]));
    };
    let mut current = [0.0_f64, 0.0_f64];
    let mut start = [0.0_f64, 0.0_f64];
    for segment in segments {
        match *segment {
            Segment::Close => current = start,
            Segment::Cubic(points) => {
                let [x1, y1, x2, y2, x, y] = points;
                let [x0, y0] = current;
                for at in extrema([x0, x1, x2, x])
                    .into_iter()
                    .chain(extrema([y0, y1, y2, y]))
                    .flatten()
                {
                    include(cubic_point(current, points, at));
                }
                include([x, y]);
                current = [x, y];
            }
            Segment::Arc([_, _, _, x, y], _)
            | Segment::Line([x, y])
            | Segment::Quad([_, _, x, y]) => {
                include([x, y]);
                current = [x, y];
            }
            Segment::Move(point) => {
                include(point);
                current = point;
                start = point;
            }
        }
    }
    bounds
}

fn color(value: &str) -> Option<u32> {
    if let Some(hex) = value.strip_prefix('#') {
        if !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        let digits: String = match hex.len() {
            3 | 4 => hex
                .chars()
                .take(3)
                .flat_map(|digit| [digit, digit])
                .collect(),
            6 | 8 => hex.chars().take(6).collect(),
            _ => return None,
        };
        return u32::from_str_radix(&digits, 16).ok();
    }
    let lower = value.to_ascii_lowercase();
    if let Some(arguments) = lower
        .strip_prefix("rgba(")
        .or_else(|| lower.strip_prefix("rgb("))
    {
        let mut channels = arguments
            .strip_suffix(')')?
            .split(|ch: char| ch == ',' || ch == '/' || ch.is_ascii_whitespace())
            .filter(|part| !part.is_empty());
        let red = channel(channels.next()?)?;
        let green = channel(channels.next()?)?;
        let blue = channel(channels.next()?)?;
        return Some((u32::from(red) << 16_u32) | (u32::from(green) << 8_u32) | u32::from(blue));
    }
    let index = NAMED_COLOR_NAMES
        .split(',')
        .position(|name| name == lower.as_str())?;
    let &[red, green, blue] = NAMED_COLOR_RGB.get(index)?;
    Some((u32::from(red) << 16_u32) | (u32::from(green) << 8_u32) | u32::from(blue))
}

fn channel(text: &str) -> Option<u8> {
    let value = match text.strip_suffix('%') {
        Some(percent) => decimal(percent)? / 100.0_f64 * 255.0_f64,
        None => decimal(text)?,
    };
    if !value.is_finite() {
        return None;
    }
    let clamped = value.clamp(0.0_f64, 255.0_f64);
    Some(
        (0_u8..=u8::MAX)
            .find(|&level| clamped < f64::from(level) + 0.5_f64)
            .unwrap_or(u8::MAX),
    )
}

fn computed<'doc, 'src>(
    document: &'doc Document<'src>,
    element: &'doc Element<'src>,
    parent: &State<'doc>,
) -> (State<'doc>, Local<'doc>) {
    let mut state = parent.clone();
    let mut local = Local {
        clip: None,
        display: true,
        opacity: 1.0_f64,
        unsupported: 0,
    };
    for (name, value) in document.declarations(element) {
        apply(document, &mut state, &mut local, name, value);
    }
    state.alpha *= local.opacity;
    (state, local)
}

fn cubic_point(start: [f64; 2], points: [f64; 6], at: f64) -> [f64; 2] {
    let [x0, y0] = start;
    let [x1, y1, x2, y2, x3, y3] = points;
    let rest = 1.0_f64 - at;
    let a = rest * rest * rest;
    let b = 3.0_f64 * rest * rest * at;
    let c = 3.0_f64 * rest * at * at;
    let d = at * at * at;
    [
        a * x0 + b * x1 + c * x2 + d * x3,
        a * y0 + b * y1 + c * y2 + d * y3,
    ]
}

fn dashes(document: &Document<'_>, value: &str) -> Option<Vec<f64>> {
    if value == "none" {
        return Some(Vec::new());
    }
    let mut list = Vec::new();
    for part in value
        .split(|ch: char| ch == ',' || ch.is_ascii_whitespace())
        .filter(|part| !part.is_empty())
    {
        let dash = document.resolve(length(part)?, Axis::Diagonal);
        if !dash.is_finite() || dash < 0.0_f64 || list.len() >= 64 {
            return None;
        }
        list.push(dash);
    }
    if list.iter().all(|dash| *dash <= 0.0_f64) {
        return Some(Vec::new());
    }
    if !list.len().is_multiple_of(2) {
        list.extend_from_within(..);
    }
    Some(list)
}

fn decimal(text: &str) -> Option<f64> {
    let bytes = text.trim().as_bytes();
    let (negative, mut rest) = match bytes.split_first() {
        Some((b'-', tail)) => (true, tail),
        Some((b'+', tail)) => (false, tail),
        _ => (false, bytes),
    };
    let mut mantissa = 0.0_f64;
    let mut significant = 0_u32;
    let mut scale = 0_i32;
    let mut digits = 0_u32;
    let mut fraction = false;
    while let Some((&byte, tail)) = rest.split_first() {
        match byte {
            b'0'..=b'9' => {
                digits = digits.saturating_add(1);
                if significant < 17 {
                    mantissa = mantissa * 10.0_f64 + f64::from(byte.wrapping_sub(b'0'));
                    if mantissa > 0.0_f64 {
                        significant = significant.saturating_add(1);
                    }
                    if fraction {
                        scale = scale.saturating_sub(1);
                    }
                } else if !fraction {
                    scale = scale.saturating_add(1);
                }
            }
            b'.' if !fraction => fraction = true,
            _ => break,
        }
        rest = tail;
    }
    if digits == 0 {
        return None;
    }
    if let Some((b'e' | b'E', tail)) = rest.split_first() {
        let (sign, mut remaining) = match tail.split_first() {
            Some((b'-', after)) => (-1_i32, after),
            Some((b'+', after)) => (1_i32, after),
            _ => (1_i32, tail),
        };
        let mut exponent = 0_i32;
        let mut seen = false;
        while let Some((&byte @ b'0'..=b'9', after)) = remaining.split_first() {
            exponent = exponent
                .saturating_mul(10_i32)
                .saturating_add(i32::from(byte.wrapping_sub(b'0')));
            seen = true;
            remaining = after;
        }
        if !seen {
            return None;
        }
        rest = remaining;
        scale = scale.saturating_add(sign.saturating_mul(exponent));
    }
    if !rest.is_empty() {
        return None;
    }
    let power = POW10
        .get(usize::try_from(scale.unsigned_abs()).ok()?)
        .copied();
    let magnitude = match power {
        Some(factor) if scale >= 0_i32 => mantissa * factor,
        Some(factor) => mantissa / factor,
        None if scale < 0_i32 || mantissa == 0.0_f64 => 0.0_f64,
        None => return None,
    };
    Some(if negative { -magnitude } else { magnitude })
}

fn decode(raw: &str) -> Result<Cow<'_, str>, SvgError> {
    if !raw.contains('&') {
        return Ok(Cow::Borrowed(raw));
    }
    let mut output = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some((head, tail)) = rest.split_once('&') {
        output.push_str(head);
        let (entity, after) = tail.split_once(';').ok_or(SvgError::Malformed)?;
        output.push(entity_char(entity).ok_or(SvgError::Malformed)?);
        rest = after;
    }
    output.push_str(rest);
    Ok(Cow::Owned(output))
}

fn element_transform(element: &Element<'_>) -> [f64; 6] {
    element
        .attribute("transform")
        .and_then(transform)
        .unwrap_or(IDENTITY)
}

fn entity_char(entity: &str) -> Option<char> {
    match entity {
        "amp" => Some('&'),
        "apos" => Some('\''),
        "gt" => Some('>'),
        "lt" => Some('<'),
        "quot" => Some('"'),
        _ => {
            let number = entity.strip_prefix('#')?;
            let code = match number.strip_prefix('x') {
                Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                None => number.parse().ok()?,
            };
            char::from_u32(code).filter(|&ch| ch != '\0')
        }
    }
}

fn extrema(values: [f64; 4]) -> [Option<f64>; 2] {
    let [p0, p1, p2, p3] = values;
    let a = -p0 + 3.0_f64 * (p1 - p2) + p3;
    let b = 2.0_f64 * (p0 - 2.0_f64 * p1 + p2);
    let c = p1 - p0;
    let inside = |at: f64| (at > 0.0_f64 && at < 1.0_f64).then_some(at);
    if a.abs() < 1e-12_f64 {
        if b.abs() < 1e-12_f64 {
            return [None, None];
        }
        return [inside(-c / b), None];
    }
    let discriminant = b * b - 4.0_f64 * a * c;
    if discriminant < 0.0_f64 {
        return [None, None];
    }
    let root = discriminant.sqrt();
    [
        inside((-b + root) / (2.0_f64 * a)),
        inside((-b - root) / (2.0_f64 * a)),
    ]
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn finite(segments: &[Segment]) -> bool {
    segments.iter().all(|segment| match *segment {
        Segment::Close => true,
        Segment::Arc(values, _) => values.iter().all(|value| value.is_finite()),
        Segment::Cubic(values) => values.iter().all(|value| value.is_finite()),
        Segment::Line(point) | Segment::Move(point) => point.iter().all(|value| value.is_finite()),
        Segment::Quad(values) => values.iter().all(|value| value.is_finite()),
    })
}

fn fit(view: [f64; 4], size: [f64; 2], aspect: &str) -> [f64; 6] {
    let [view_x, view_y, view_width, view_height] = view;
    let [width, height] = size;
    let mut words = aspect
        .split_ascii_whitespace()
        .filter(|word| *word != "defer");
    let align = words.next().unwrap_or("xMidYMid");
    let slice = words.next() == Some("slice");
    let scale_x = width / view_width;
    let scale_y = height / view_height;
    if align == "none" {
        return [
            scale_x,
            0.0_f64,
            0.0_f64,
            scale_y,
            -view_x * scale_x,
            -view_y * scale_y,
        ];
    }
    let scale = if slice {
        scale_x.max(scale_y)
    } else {
        scale_x.min(scale_y)
    };
    let factor = |part: Option<&str>| match part {
        Some("Min" | "YMin") => 0.0_f64,
        Some("Max" | "YMax") => 1.0_f64,
        Some(_) | None => 0.5_f64,
    };
    let horizontal = factor(align.get(1..4));
    let vertical = factor(align.get(4..));
    [
        scale,
        0.0_f64,
        0.0_f64,
        scale,
        (width - view_width * scale) * horizontal - view_x * scale,
        (height - view_height * scale) * vertical - view_y * scale,
    ]
}

fn geometry(document: &Document<'_>, element: &Element<'_>) -> Result<Vec<Segment>, SvgError> {
    let value =
        |name: &str, axis: Axis| document.length(element, name, axis, Length::Absolute(0.0_f64));
    Ok(match element.name {
        "circle" => {
            let radius = value("r", Axis::Diagonal);
            ellipse(
                [value("cx", Axis::Horizontal), value("cy", Axis::Vertical)],
                [radius, radius],
            )
        }
        "ellipse" => {
            let rx = element
                .attribute("rx")
                .map(|_| value("rx", Axis::Horizontal));
            let ry = element.attribute("ry").map(|_| value("ry", Axis::Vertical));
            ellipse(
                [value("cx", Axis::Horizontal), value("cy", Axis::Vertical)],
                [rx.or(ry).unwrap_or(0.0_f64), ry.or(rx).unwrap_or(0.0_f64)],
            )
        }
        "line" => vec![
            Segment::Move([value("x1", Axis::Horizontal), value("y1", Axis::Vertical)]),
            Segment::Line([value("x2", Axis::Horizontal), value("y2", Axis::Vertical)]),
        ],
        "path" => element.attribute("d").map_or(Ok(Vec::new()), path)?,
        "polygon" | "polyline" => polyline(
            element.attribute("points").unwrap_or_default(),
            if element.name == "polygon" {
                Outline::Closed
            } else {
                Outline::Open
            },
        )?,
        "rect" => {
            let width = value("width", Axis::Horizontal);
            let height = value("height", Axis::Vertical);
            let rx = element
                .attribute("rx")
                .map(|_| value("rx", Axis::Horizontal))
                .filter(|radius| *radius >= 0.0_f64);
            let ry = element
                .attribute("ry")
                .map(|_| value("ry", Axis::Vertical))
                .filter(|radius| *radius >= 0.0_f64);
            rectangle(
                [
                    value("x", Axis::Horizontal),
                    value("y", Axis::Vertical),
                    width,
                    height,
                ],
                [
                    rx.or(ry).unwrap_or(0.0_f64).min(width / 2.0_f64),
                    ry.or(rx).unwrap_or(0.0_f64).min(height / 2.0_f64),
                ],
            )
        }
        _ => Vec::new(),
    })
}

fn ellipse(center: [f64; 2], radii: [f64; 2]) -> Vec<Segment> {
    let [cx, cy] = center;
    let [rx, ry] = radii;
    if rx <= 0.0_f64 || ry <= 0.0_f64 {
        return Vec::new();
    }
    let kx = rx * KAPPA;
    let ky = ry * KAPPA;
    vec![
        Segment::Move([cx + rx, cy]),
        Segment::Cubic([cx + rx, cy + ky, cx + kx, cy + ry, cx, cy + ry]),
        Segment::Cubic([cx - kx, cy + ry, cx - rx, cy + ky, cx - rx, cy]),
        Segment::Cubic([cx - rx, cy - ky, cx - kx, cy - ry, cx, cy - ry]),
        Segment::Cubic([cx + kx, cy - ry, cx + rx, cy - ky, cx + rx, cy]),
        Segment::Close,
    ]
}

fn inline_declarations(text: &str) -> impl Iterator<Item = (&str, &str)> {
    text.split(';')
        .filter_map(|item| item.split_once(':'))
        .map(|(name, value)| {
            let trimmed = value.trim();
            (
                name.trim(),
                trimmed
                    .strip_suffix("!important")
                    .unwrap_or(trimmed)
                    .trim_end(),
            )
        })
}

fn is_identity(matrix: [f64; 6]) -> bool {
    matrix
        .iter()
        .zip(IDENTITY)
        .all(|(value, expected)| (value - expected).abs() < 1e-12_f64)
}

fn is_shape(name: &str) -> bool {
    matches!(
        name,
        "circle" | "ellipse" | "line" | "path" | "polygon" | "polyline" | "rect"
    )
}

fn length(text: &str) -> Option<Length> {
    let mut scanner = Scanner {
        position: 0,
        text: text.trim(),
    };
    let value = scanner.number()?;
    let scale = match scanner.tail() {
        "" | "px" => 1.0_f64,
        "%" => return Some(Length::Percent(value / 100.0_f64)),
        "cm" => 96.0_f64 / 2.54_f64,
        "em" | "pc" => 16.0_f64,
        "ex" => 8.0_f64,
        "in" => 96.0_f64,
        "mm" => 96.0_f64 / 25.4_f64,
        "pt" => 4.0_f64 / 3.0_f64,
        _ => return None,
    };
    Some(Length::Absolute(value * scale))
}

fn local_name(qualified: &str) -> &str {
    match qualified.split_once(':') {
        Some(("svg", name)) => name,
        Some(_) | None => qualified,
    }
}

const fn merge(first: Option<[f64; 4]>, second: Option<[f64; 4]>) -> Option<[f64; 4]> {
    match (first, second) {
        (Some([left, top, right, bottom]), Some([x0, y0, x1, y1])) => {
            Some([left.min(x0), top.min(y0), right.max(x1), bottom.max(y1)])
        }
        (Some(bounds), None) | (None, Some(bounds)) => Some(bounds),
        (None, None) => None,
    }
}

fn extent(shape: &Shape, matrix: [f64; 6]) -> Option<[f64; 4]> {
    match shape {
        Shape::Path(_, segments) => bbox(&transformed(segments, matrix)),
        Shape::Group(group) => {
            let local = group.matrix.map_or(matrix, |own| concat(own, matrix));
            group
                .shapes
                .iter()
                .fold(None, |bounds, child| merge(bounds, extent(child, local)))
        }
        Shape::Ellipse(..) | Shape::Rect(..) => None,
    }
}

fn opacity(value: &str) -> Option<f64> {
    let parsed = match value.strip_suffix('%') {
        Some(percent) => decimal(percent)? / 100.0_f64,
        None => decimal(value)?,
    };
    parsed.is_finite().then(|| parsed.clamp(0.0_f64, 1.0_f64))
}

fn paint(value: &str) -> Option<Paint<'_>> {
    if matches!(value, "none" | "transparent") {
        return Some(Paint::Absent);
    }
    if value.eq_ignore_ascii_case("currentcolor") {
        return Some(Paint::Current);
    }
    if value.starts_with("url(") {
        let id = url(value)?;
        let (_, tail) = value.split_once(')')?;
        let fallback = match tail.trim() {
            "" | "none" => None,
            other => Some(color(other)?),
        };
        return Some(Paint::Server(id, fallback));
    }
    color(value).map(Paint::Color)
}

fn path(data: &str) -> Result<Vec<Segment>, SvgError> {
    let mut scanner = Scanner {
        position: 0,
        text: data,
    };
    let mut builder = PathBuilder::default();
    let mut previous: Option<u8> = None;
    while !scanner.done() {
        let letter = match scanner.peek().filter(u8::is_ascii_alphabetic) {
            Some(letter) => {
                scanner.advance(1);
                letter
            }
            None => match previous {
                Some(b'M') => b'L',
                Some(b'm') => b'l',
                Some(b'Z' | b'z') | None => return Err(SvgError::Path),
                Some(other) => other,
            },
        };
        if builder.segments.is_empty() && !matches!(letter, b'M' | b'm') {
            return Err(SvgError::Path);
        }
        builder
            .command(letter, &mut scanner)
            .ok_or(SvgError::Path)?;
        previous = Some(letter);
        if builder.segments.len() > MAX_SEGMENTS {
            return Err(SvgError::PathLimit);
        }
    }
    Ok(builder.segments)
}

fn polyline(text: &str, outline: Outline) -> Result<Vec<Segment>, SvgError> {
    let mut scanner = Scanner { position: 0, text };
    let mut segments = Vec::new();
    while let Some(x) = scanner.number()
        && let Some(y) = scanner.number()
    {
        segments.push(if segments.is_empty() {
            Segment::Move([x, y])
        } else {
            Segment::Line([x, y])
        });
        if segments.len() > MAX_SEGMENTS {
            return Err(SvgError::PathLimit);
        }
    }
    if outline == Outline::Closed && !segments.is_empty() {
        segments.push(Segment::Close);
    }
    Ok(segments)
}

fn rectangle(frame: [f64; 4], radii: [f64; 2]) -> Vec<Segment> {
    let [x, y, width, height] = frame;
    let [rx, ry] = radii;
    if width <= 0.0_f64 || height <= 0.0_f64 {
        return Vec::new();
    }
    let right = x + width;
    let bottom = y + height;
    if rx <= 0.0_f64 || ry <= 0.0_f64 {
        return vec![
            Segment::Move([x, y]),
            Segment::Line([right, y]),
            Segment::Line([right, bottom]),
            Segment::Line([x, bottom]),
            Segment::Close,
        ];
    }
    let kx = rx * KAPPA;
    let ky = ry * KAPPA;
    vec![
        Segment::Move([x + rx, y]),
        Segment::Line([right - rx, y]),
        Segment::Cubic([right - rx + kx, y, right, y + ry - ky, right, y + ry]),
        Segment::Line([right, bottom - ry]),
        Segment::Cubic([
            right,
            bottom - ry + ky,
            right - rx + kx,
            bottom,
            right - rx,
            bottom,
        ]),
        Segment::Line([x + rx, bottom]),
        Segment::Cubic([x + rx - kx, bottom, x, bottom - ry + ky, x, bottom - ry]),
        Segment::Line([x, y + ry]),
        Segment::Cubic([x, y + ry - ky, x + rx - kx, y, x + rx, y]),
        Segment::Close,
    ]
}

fn reflect(previous: Option<[f64; 2]>, current: [f64; 2]) -> [f64; 2] {
    let [x, y] = current;
    previous.map_or(current, |[px, py]| [2.0_f64 * x - px, 2.0_f64 * y - py])
}

fn selector(text: &str) -> Option<Selector<'_>> {
    let identifier = |name: &str| {
        !name.is_empty()
            && name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    };
    if text == "*" {
        return Some(Selector::Universal);
    }
    if let Some(name) = text.strip_prefix('.') {
        return identifier(name).then_some(Selector::Class(name));
    }
    if let Some(name) = text.strip_prefix('#') {
        return identifier(name).then_some(Selector::Id(name));
    }
    identifier(text).then_some(Selector::Tag(text))
}

fn set_flag(flags: &mut u8, bit: u8, value: &str) {
    if value.is_empty() || value == "none" {
        *flags &= !bit;
    } else {
        *flags |= bit;
    }
}

fn size(element: &Element<'_>) -> Result<[f64; 2], SvgError> {
    let view = element
        .attribute("viewBox")
        .map(|text| view_box(text).ok_or(SvgError::Size))
        .transpose()?;
    let absolute = |name: &str| match element.attribute(name).and_then(length) {
        Some(Length::Absolute(value)) => Some(value),
        Some(Length::Percent(_)) | None => None,
    };
    let size = match (absolute("width"), absolute("height"), view) {
        (Some(width), Some(height), _) => [width, height],
        (Some(width), None, Some([_, _, view_width, view_height])) => {
            [width, width * view_height / view_width]
        }
        (None, Some(height), Some([_, _, view_width, view_height])) => {
            [height * view_width / view_height, height]
        }
        (None, None, Some([_, _, view_width, view_height])) => [view_width, view_height],
        (Some(_) | None, None | Some(_), None) => return Err(SvgError::Size),
    };
    if size
        .iter()
        .all(|value| value.is_finite() && *value > 0.0_f64 && *value <= MAX_NUMBER)
    {
        Ok(size)
    } else {
        Err(SvgError::Size)
    }
}

fn skip_at_rule(text: &str) -> &str {
    let after = |offset: usize| text.get(offset.saturating_add(1)..).unwrap_or_default();
    match (text.find('{'), text.find(';')) {
        (Some(open), Some(end)) if end < open => after(end),
        (Some(open), _) => {
            let mut depth = 0_usize;
            for (offset, byte) in text.bytes().enumerate().skip(open) {
                if byte == b'{' {
                    depth = depth.saturating_add(1);
                } else if byte == b'}' {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        return after(offset);
                    }
                }
            }
            ""
        }
        (None, Some(end)) => after(end),
        (None, None) => "",
    }
}

fn skip_comments(text: &str) -> &str {
    let mut rest = text.trim_start();
    while let Some(comment) = rest.strip_prefix("/*") {
        rest = comment
            .split_once("*/")
            .map_or("", |(_, tail)| tail)
            .trim_start();
    }
    rest
}

fn gradient_stops<'src>(document: &Document<'src>, element: &Element<'src>) -> Vec<Stop> {
    let mut previous = 0.0_f64;
    element
        .children
        .iter()
        .filter_map(|&index| document.elements.get(index))
        .filter(|stop| stop.name == "stop")
        .map(|stop| {
            previous = stop
                .attribute("offset")
                .and_then(opacity)
                .unwrap_or(0.0_f64)
                .max(previous);
            let rgb = document
                .declarations(stop)
                .into_iter()
                .filter(|&(name, _)| name == "stop-color")
                .filter_map(|(_, value)| color(value))
                .next_back()
                .unwrap_or(0);
            let alpha = document
                .declarations(stop)
                .into_iter()
                .filter(|&(name, _)| name == "stop-opacity")
                .filter_map(|(_, value)| opacity(value))
                .next_back()
                .unwrap_or(1.0_f64);
            Stop {
                color: rgb,
                offset: previous,
                opacity: alpha,
            }
        })
        .collect()
}

fn stylesheet<'src>(text: &'src str, rules: &mut Vec<Rule<'src>>) -> Result<(), SvgError> {
    let mut rest = text;
    loop {
        rest = skip_comments(rest);
        if rest.starts_with('@') {
            rest = skip_at_rule(rest);
            continue;
        }
        let Some((selectors, after)) = rest.split_once('{') else {
            return Ok(());
        };
        let Some((body, tail)) = after.split_once('}') else {
            return Ok(());
        };
        rest = tail;
        let declarations: Vec<_> = inline_declarations(body).collect();
        for parsed in selectors
            .split(',')
            .filter_map(|part| selector(part.trim()))
        {
            if rules.len() >= MAX_RULES {
                return Err(SvgError::StyleLimit);
            }
            rules.push(Rule {
                declarations: declarations.clone(),
                selector: parsed,
            });
        }
    }
}

fn transform(text: &str) -> Option<[f64; 6]> {
    let mut scanner = Scanner { position: 0, text };
    let mut result = IDENTITY;
    while !scanner.done() {
        let name = scanner.word();
        scanner.separators();
        if scanner.peek() != Some(b'(') {
            return None;
        }
        scanner.advance(1);
        let mut values = [0.0_f64; 6];
        let mut count = 0_usize;
        loop {
            scanner.separators();
            if scanner.peek() == Some(b')') {
                scanner.advance(1);
                break;
            }
            *values.get_mut(count)? = scanner.number()?;
            count = count.saturating_add(1);
        }
        let [a, b, c, ..] = values;
        let matrix = match (name, count) {
            ("matrix", 6) => values,
            ("rotate", 1 | 3) => {
                let (sin, cos) = a.to_radians().sin_cos();
                concat(
                    [1.0_f64, 0.0_f64, 0.0_f64, 1.0_f64, -b, -c],
                    concat(
                        [cos, sin, -sin, cos, 0.0_f64, 0.0_f64],
                        [1.0_f64, 0.0_f64, 0.0_f64, 1.0_f64, b, c],
                    ),
                )
            }
            ("scale", 1) => [a, 0.0_f64, 0.0_f64, a, 0.0_f64, 0.0_f64],
            ("scale", 2) => [a, 0.0_f64, 0.0_f64, b, 0.0_f64, 0.0_f64],
            ("skewX", 1) => [
                1.0_f64,
                0.0_f64,
                a.to_radians().tan(),
                1.0_f64,
                0.0_f64,
                0.0_f64,
            ],
            ("skewY", 1) => [
                1.0_f64,
                a.to_radians().tan(),
                0.0_f64,
                1.0_f64,
                0.0_f64,
                0.0_f64,
            ],
            ("translate", 1 | 2) => [1.0_f64, 0.0_f64, 0.0_f64, 1.0_f64, a, b],
            _ => return None,
        };
        result = concat(matrix, result);
    }
    Some(result)
}

fn transformed(segments: &[Segment], matrix: [f64; 6]) -> Vec<Segment> {
    let [a, b, c, d, e, f] = matrix;
    let map = |x: f64, y: f64| [a * x + c * y + e, b * x + d * y + f];
    segments
        .iter()
        .map(|segment| match *segment {
            Segment::Close => Segment::Close,
            Segment::Cubic([x1, y1, x2, y2, x, y]) => {
                let [ax, ay] = map(x1, y1);
                let [bx, by] = map(x2, y2);
                let [cx, cy] = map(x, y);
                Segment::Cubic([ax, ay, bx, by, cx, cy])
            }
            Segment::Line([x, y]) => Segment::Line(map(x, y)),
            Segment::Move([x, y]) => Segment::Move(map(x, y)),
            Segment::Quad([x1, y1, x, y]) => {
                let [ax, ay] = map(x1, y1);
                let [bx, by] = map(x, y);
                Segment::Quad([ax, ay, bx, by])
            }
            Segment::Arc(..) => *segment,
        })
        .collect()
}

fn unsupported_element(name: &str) -> Option<SvgError> {
    let feature = match name {
        "filter" => UnsupportedFeature::Filter,
        "foreignObject" => UnsupportedFeature::ForeignObject,
        "marker" => UnsupportedFeature::Marker,
        "mask" => UnsupportedFeature::Mask,
        "pattern" => UnsupportedFeature::Pattern,
        "script" => UnsupportedFeature::Script,
        _ => return None,
    };
    Some(SvgError::Unsupported(feature))
}

fn url(value: &str) -> Option<&str> {
    let (inner, _) = value.strip_prefix("url(")?.split_once(')')?;
    inner
        .trim()
        .trim_matches(|ch| ch == '"' || ch == '\'')
        .strip_prefix('#')
}

fn view_box(text: &str) -> Option<[f64; 4]> {
    let mut scanner = Scanner { position: 0, text };
    let values = [
        scanner.number()?,
        scanner.number()?,
        scanner.number()?,
        scanner.number()?,
    ];
    let [_, _, width, height] = values;
    (scanner.done() && width > 0.0_f64 && height > 0.0_f64).then_some(values)
}

fn viewport(element: &Element<'_>, size: [f64; 2]) -> Option<([f64; 6], Vec<Segment>)> {
    let [width, height] = size;
    if !(width > 0.0_f64 && height > 0.0_f64) {
        return None;
    }
    let matrix = match element.attribute("viewBox") {
        Some(text) => fit(
            view_box(text)?,
            size,
            element.attribute("preserveAspectRatio").unwrap_or_default(),
        ),
        None => IDENTITY,
    };
    let [scale_x, _, _, scale_y, offset_x, offset_y] = matrix;
    let left = -offset_x / scale_x;
    let top = -offset_y / scale_y;
    let clip = rectangle(
        [left, top, width / scale_x, height / scale_y],
        [0.0_f64, 0.0_f64],
    );
    Some((matrix, clip))
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::default_numeric_fallback,
        reason = "SVG fixture coordinates stay next to the assertion they describe"
    )]

    use super::*;
    use core::time::Duration;
    use std::time::Instant;

    const ACME: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 64" width="240" height="64">
  <title>Acme</title>
  <defs>
    <linearGradient id="brand" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ff6a00"/>
      <stop offset="1" stop-color="#ee0979"/>
    </linearGradient>
  </defs>
  <circle cx="32" cy="32" r="28" fill="url(#brand)"/>
  <path d="M20 44L32 16l12 28h-7l-5-12-5 12z" fill="#fff"/>
  <g fill="#1d1d1f" transform="translate(72 18)">
    <path d="M10.6 0h5.2l10.4 28h-5.6l-2.2-6.2H7.9L5.7 28H.4zm-1.2 17.3h7.8L13.3 6.4z"/>
    <path d="M40.2 28.5c-8 0-13.2-5.9-13.2-14.3S32.2 0 40.3 0c5.9 0 10.4 3.2 11.7 8.6h-5.5C45.4 6 43.2 4.6 40.3 4.6c-4.9 0-7.9 3.9-7.9 9.6s3 9.7 7.9 9.7c3 0 5.2-1.5 6.2-4.1h5.5c-1.4 5.4-5.9 8.7-11.8 8.7z"/>
    <path d="M56 0h5.6l7.5 19.6L76.6 0h5.6v28h-5V9.9L70.9 25h-3.7L61 9.9V28h-5z"/>
  </g>
</svg>"##;

    const ILLUSTRATOR: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<!-- Generator: Adobe Illustrator 27.0.0, SVG Export Plug-In  -->
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg version="1.1" id="Layer_1" xmlns="http://www.w3.org/2000/svg" x="0px" y="0px" viewBox="0 0 200 80" style="enable-background:new 0 0 200 80;" xml:space="preserve">
<style type="text/css">
  <![CDATA[
  .st0{fill:#0057B8;}
  .st1{fill:#FFD700;stroke:#003A7A;stroke-width:2;stroke-miterlimit:10;}
  .st2{fill:none;stroke:#0057B8;stroke-width:3;stroke-linecap:round;}
  ]]>
</style>
<rect x="4" y="4" class="st0" width="72" height="72" rx="12"/>
<polygon class="st1" points="40,14 49,32 69,34 54,48 58,68 40,58 22,68 26,48 11,34 31,32 "/>
<g>
  <path class="st0" d="M92,24h14c7.7,0,12,4.1,12,10.2c0,6.2-4.3,10.3-12,10.3h-7.4V58H92V24z M105.6,39.1c3.6,0,5.6-1.6,5.6-4.9c0-3.2-2-4.8-5.6-4.8h-7v9.7H105.6z"/>
  <path class="st0" d="M122,24h6.6v34H122V24z"/>
  <polyline class="st2" points="134,58 146,24 158,58"/>
</g>
</svg>
"#;

    const INKSCAPE: &str = r##"<svg xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:cc="http://creativecommons.org/ns#" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:svg="http://www.w3.org/2000/svg" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" width="64mm" height="32mm" viewBox="0 0 64 32" version="1.1" id="svg8" inkscape:version="1.0" sodipodi:docname="logo.svg">
  <defs id="defs2">
    <linearGradient inkscape:collect="always" id="linearGradient833">
      <stop style="stop-color:#00c6ff;stop-opacity:1" offset="0" id="stop829"/>
      <stop style="stop-color:#0072ff;stop-opacity:1" offset="1" id="stop831"/>
    </linearGradient>
    <radialGradient inkscape:collect="always" xlink:href="#linearGradient833" id="radialGradient835" cx="16" cy="16" fx="12" fy="12" r="14" gradientUnits="userSpaceOnUse"/>
    <clipPath clipPathUnits="userSpaceOnUse" id="clipPath840">
      <rect style="fill:#000" id="rect838" width="28" height="28" x="2" y="2" ry="6"/>
    </clipPath>
    <path id="dot" d="m 0,0 a 2,2 0 1,0 4,0 a 2,2 0 1,0 -4,0 z"/>
  </defs>
  <sodipodi:namedview id="base" pagecolor="#ffffff" inkscape:zoom="2"/>
  <metadata id="metadata5"><rdf:RDF><cc:Work rdf:about=""><dc:format>image/svg+xml</dc:format><dc:title>Logo</dc:title></cc:Work></rdf:RDF></metadata>
  <g inkscape:label="Layer 1" inkscape:groupmode="layer" id="layer1">
    <circle style="fill:url(#radialGradient835);fill-opacity:1;stroke:none" id="path10" cx="16" cy="16" r="14" clip-path="url(#clipPath840)"/>
    <use xlink:href="#dot" transform="translate(10,14)" style="fill:#ffffff"/>
    <use xlink:href="#dot" x="18" y="14" style="fill:#ffffff"/>
    <path style="fill:none;stroke:#ffffff;stroke-width:1.5;stroke-linecap:round" d="m 10,22 c 3,3 9,3 12,0"/>
    <path style="fill:#0b1f3a" transform="matrix(1,0,0,1,34,8)" d="M 0,0 H 4 V 12 H 10 V 16 H 0 Z M 12,0 h 4 v 16 h -4 z"/>
  </g>
</svg>"##;

    const OPEN: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="100" height="100">"#;

    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Fill {
        Gradient(usize),
        Solid(u32),
    }

    #[derive(Clone, Debug, PartialEq)]
    struct Stroke {
        cap: u8,
        color: Fill,
        dash: Vec<f64>,
        join: u8,
        miter: f64,
        width: f64,
    }

    #[derive(Clone, Debug, PartialEq)]
    enum Op {
        Path {
            even_odd: bool,
            fill: Option<Fill>,
            fill_alpha: f64,
            segments: Vec<Segment>,
            stroke: Option<Stroke>,
            stroke_alpha: f64,
        },
        Pop,
        Push {
            clip: Option<(Vec<Segment>, bool)>,
            transform: [f64; 6],
        },
    }

    #[derive(Debug, PartialEq)]
    struct Vector {
        gradients: Vec<Gradient>,
        height: f64,
        ops: Vec<Op>,
        width: f64,
    }

    fn fill(source: &Source, gradients: &mut Vec<Gradient>) -> Fill {
        match source {
            Source::Solid(color) => Fill::Solid(*color),
            Source::Gradient(gradient) => {
                let known = gradients.iter().position(|seen| seen == gradient.as_ref());
                Fill::Gradient(known.unwrap_or_else(|| {
                    gradients.push(gradient.as_ref().clone());
                    gradients.len().saturating_sub(1)
                }))
            }
        }
    }

    fn flatten(shapes: &[Shape], gradients: &mut Vec<Gradient>, ops: &mut Vec<Op>) {
        for shape in shapes {
            match shape {
                Shape::Path(paint, segments) => ops.push(Op::Path {
                    even_odd: paint.even_odd,
                    fill: paint
                        .fill
                        .as_ref()
                        .map(|tint| fill(&tint.source, gradients)),
                    fill_alpha: paint.fill.as_ref().map_or(1.0, |tint| tint.opacity),
                    segments: segments.clone(),
                    stroke: paint.stroke.as_ref().map(|line| Stroke {
                        cap: line.cap,
                        color: fill(&line.tint.source, gradients),
                        dash: paint.dash.clone(),
                        join: line.join,
                        miter: line.miter,
                        width: line.width,
                    }),
                    stroke_alpha: paint.stroke.as_ref().map_or(1.0, |line| line.tint.opacity),
                }),
                Shape::Group(group) => {
                    ops.push(Op::Push {
                        clip: group
                            .clip
                            .as_ref()
                            .map(|clip| (clip.segments.clone(), clip.even_odd)),
                        transform: group.matrix.unwrap_or(IDENTITY),
                    });
                    flatten(&group.shapes, gradients, ops);
                    ops.push(Op::Pop);
                }
                Shape::Ellipse(..) | Shape::Rect(..) => panic!("SVG emits paths and groups only"),
            }
        }
    }

    fn view(drawing: &Drawing) -> Vector {
        let [_, _, width, height] = drawing.view.unwrap();
        let mut gradients = Vec::new();
        let mut ops = Vec::new();
        flatten(&drawing.shapes, &mut gradients, &mut ops);
        Vector {
            gradients,
            height,
            ops,
            width,
        }
    }

    fn parsed(source: &[u8]) -> Result<Vector, SvgError> {
        parse(source).map(|drawing| view(&drawing))
    }

    fn draw(body: &str) -> Vector {
        parsed(format!("{OPEN}{body}</svg>").as_bytes()).unwrap()
    }

    fn rejected(body: &str) -> SvgError {
        parsed(format!("{OPEN}{body}</svg>").as_bytes()).unwrap_err()
    }

    fn inner(vector: &Vector) -> &[Op] {
        match vector.ops.as_slice() {
            [] => &[],
            [_, middle @ .., _] => middle,
            [_] => panic!("unbalanced root"),
        }
    }

    fn painted(vector: &Vector) -> Vec<&Op> {
        vector
            .ops
            .iter()
            .filter(|op| matches!(op, Op::Path { .. }))
            .collect()
    }

    fn outline(op: &Op) -> &[Segment] {
        let Op::Path { segments, .. } = op else {
            panic!("expected a path, found {op:?}");
        };
        segments
    }

    fn fill_of(op: &Op) -> Option<Fill> {
        let Op::Path { fill, .. } = op else {
            panic!("expected a path, found {op:?}");
        };
        *fill
    }

    fn stroke_of(op: &Op) -> Option<Stroke> {
        let Op::Path { stroke, .. } = op else {
            panic!("expected a path, found {op:?}");
        };
        stroke.clone()
    }

    fn pushed(op: &Op) -> ([f64; 6], Option<(Vec<Segment>, bool)>) {
        let Op::Push { transform, clip } = op else {
            panic!("expected a push, found {op:?}");
        };
        (*transform, clip.clone())
    }

    fn near(actual: f64, expected: f64) -> bool {
        (actual - expected).abs() < 1e-6
    }

    fn assert_numbers(actual: &[f64], expected: &[f64]) {
        assert_eq!(actual.len(), expected.len(), "{actual:?} != {expected:?}");
        assert!(
            actual
                .iter()
                .zip(expected)
                .all(|(value, wanted)| near(*value, *wanted)),
            "{actual:?} != {expected:?}"
        );
    }

    fn end_of(segment: Segment) -> [f64; 2] {
        match segment {
            Segment::Close | Segment::Arc(..) | Segment::Quad(_) => {
                panic!("SVG paths end on points")
            }
            Segment::Cubic([_, _, _, _, x, y]) | Segment::Line([x, y]) | Segment::Move([x, y]) => {
                [x, y]
            }
        }
    }

    fn insert(bytes: &mut Vec<u8>, at: usize, chunk: &[u8]) {
        let tail = bytes.split_off(at.min(bytes.len()));
        bytes.extend_from_slice(chunk);
        bytes.extend(tail);
    }

    #[test]
    fn decimals_match_the_standard_parser() {
        for text in [
            "0",
            "-0",
            "1",
            "+2.5",
            ".5",
            "5.",
            "-.25",
            "12.75e2",
            "3E-2",
            "1e+3",
            "0.000001",
            "1234567.125",
            "9.999999",
            "0.1",
            "0.2",
            "0.3",
            "17.000000000000000001",
            "6e-30",
        ] {
            let expected: f64 = text.parse().unwrap_or(f64::NAN);
            let parsed = decimal(text).unwrap_or(f64::NAN);
            assert!(
                (parsed - expected).abs() <= expected.abs() * 1e-15 + 1e-20,
                "{text}: {parsed} != {expected}"
            );
        }
        for text in ["", ".", "-", "1e", "1e+", "1.2.3", "1x", "e5", "1e99"] {
            assert_eq!(decimal(text), None, "{text}");
        }
    }

    #[test]
    fn path_grammar_accepts_implicit_commands_and_compact_numbers() {
        assert_eq!(
            path("M1.5.5L-2e-3 10 20 20m10 10 5 5").unwrap(),
            vec![
                Segment::Move([1.5, 0.5]),
                Segment::Line([-0.002, 10.0]),
                Segment::Line([20.0, 20.0]),
                Segment::Move([30.0, 30.0]),
                Segment::Line([35.0, 35.0]),
            ]
        );
        assert_eq!(
            path("M 1,2 3,4").unwrap(),
            vec![Segment::Move([1.0, 2.0]), Segment::Line([3.0, 4.0])]
        );
        assert_eq!(path("").unwrap(), Vec::new());
    }

    #[test]
    fn path_grammar_handles_relative_axis_and_close_commands() {
        assert_eq!(
            path("M10 10 h5 v5 H0 V0 l1 1 z L 3 3 M10 10 l5 0 z l1 1").unwrap(),
            vec![
                Segment::Move([10.0, 10.0]),
                Segment::Line([15.0, 10.0]),
                Segment::Line([15.0, 15.0]),
                Segment::Line([0.0, 15.0]),
                Segment::Line([0.0, 0.0]),
                Segment::Line([1.0, 1.0]),
                Segment::Close,
                Segment::Line([3.0, 3.0]),
                Segment::Move([10.0, 10.0]),
                Segment::Line([15.0, 10.0]),
                Segment::Close,
                Segment::Line([11.0, 11.0]),
            ]
        );
    }

    #[test]
    fn path_grammar_reflects_smooth_controls() {
        let smooth = path("M0 0 C0 10 10 10 10 0 S20 -10 20 0").unwrap();
        assert_eq!(
            smooth[2],
            Segment::Cubic([10.0, -10.0, 20.0, -10.0, 20.0, 0.0])
        );
        let quadratic = path("M0 0 Q5 10 10 0 T20 0").unwrap();
        let Segment::Cubic(second) = quadratic[2] else {
            panic!("expected a cubic");
        };
        assert_numbers(
            &second,
            &[
                10.0 + 10.0 / 3.0,
                -20.0 / 3.0,
                20.0 - 10.0 / 3.0,
                -20.0 / 3.0,
                20.0,
                0.0,
            ],
        );
        let unpaired = path("M0 0 S10 10 20 0").unwrap();
        assert_eq!(
            unpaired[1],
            Segment::Cubic([0.0, 0.0, 10.0, 10.0, 20.0, 0.0])
        );
        let reset = path("M0 0 C0 10 10 10 10 0 L20 0 S30 10 40 0").unwrap();
        assert_eq!(reset[3], Segment::Cubic([20.0, 0.0, 30.0, 10.0, 40.0, 0.0]));
    }

    #[test]
    fn arcs_become_cubics_that_reach_their_endpoints() {
        let compact = path("M0 0a1 1 0 011 1").unwrap();
        assert_eq!(compact.len(), 2);
        assert_eq!(end_of(compact[1]), [1.0, 1.0]);
        let corrected = path("M0 0 A1 1 0 0 1 10 0").unwrap();
        assert_eq!(corrected.len(), 3);
        assert_numbers(&end_of(corrected[1]), &[5.0, -5.0]);
        assert_eq!(end_of(corrected[2]), [10.0, 0.0]);
        let large = path("M0 0 A5 5 0 1 0 0 10").unwrap();
        assert_eq!(end_of(*large.last().unwrap()), [0.0, 10.0]);
        assert!(large.len() >= 3);
        assert_eq!(
            path("M0 0 A0 5 0 0 1 10 0").unwrap(),
            vec![Segment::Move([0.0, 0.0]), Segment::Line([10.0, 0.0])]
        );
        assert_eq!(path("M0 0 A5 5 0 0 1 0 0").unwrap().len(), 1);
        let rotated = path("M0 0 A10 5 30 0 1 10 10").unwrap();
        assert_eq!(end_of(*rotated.last().unwrap()), [10.0, 10.0]);
        let circle = path("m 0,0 a 2,2 0 1,0 4,0 a 2,2 0 1,0 -4,0 z").unwrap();
        assert_eq!(circle.len(), 6);
        let bounds = bbox(&circle).unwrap();
        assert_numbers(&bounds, &[0.0, -2.0, 4.0, 2.0]);
    }

    #[test]
    fn invalid_path_data_is_rejected() {
        for data in [
            "L1 2",
            "M1",
            "M0 0Z5 5",
            "M0 0 L1e9 0",
            "M0 0 A1 1 0 2 0 5 5",
            "M0 0 X1 1",
            "M0 0 L1 1 2",
            "M0 0 L. 1",
        ] {
            assert_eq!(path(data), Err(SvgError::Path), "{data}");
        }
        assert_eq!(rejected(r#"<path d="L1 1"/>"#), SvgError::Path);
    }

    #[test]
    fn rectangles_round_their_corners() {
        let rounded = draw(r#"<rect x="10" y="20" width="100" height="50" rx="10"/>"#);
        let segments = outline(&inner(&rounded)[0]);
        assert_eq!(segments.len(), 10);
        assert_eq!(segments[0], Segment::Move([20.0, 20.0]));
        assert_eq!(segments[1], Segment::Line([100.0, 20.0]));
        assert_eq!(segments[3], Segment::Line([110.0, 60.0]));
        assert_eq!(segments[9], Segment::Close);
        let clamped = draw(r#"<rect x="10" y="20" width="100" height="50" rx="80"/>"#);
        let clamped_segments = outline(&inner(&clamped)[0]);
        assert!(clamped_segments.len() > 3);
        assert_eq!(clamped_segments[0], Segment::Move([60.0, 20.0]));
        assert_eq!(clamped_segments[3], Segment::Line([110.0, 45.0]));
        let square = draw(r#"<rect width="10" height="10"/>"#);
        assert_eq!(outline(&inner(&square)[0]).len(), 5);
        let nothing: &[Op] = &[];
        assert_eq!(inner(&draw(r#"<rect width="0" height="10"/>"#)), nothing);
        let percent = draw(r#"<rect width="50%" height="25%"/>"#);
        assert_eq!(outline(&inner(&percent)[0])[2], Segment::Line([50.0, 25.0]));
    }

    #[test]
    fn basic_shapes_produce_outlines() {
        let vector = draw(
            r#"<circle cx="5" cy="5" r="5"/><ellipse cx="5" cy="5" rx="4"/><line x1="0" y1="0" x2="5" y2="5" stroke="red"/><polyline points="0,0 1,1 2,0 3" fill="none" stroke="red"/><polygon points="0 0 4 0 2 3"/><circle r="0"/>"#,
        );
        let shapes = painted(&vector);
        assert_eq!(shapes.len(), 5);
        assert_eq!(outline(shapes[0]).len(), 6);
        assert_eq!(outline(shapes[0])[0], Segment::Move([10.0, 5.0]));
        assert_eq!(outline(shapes[1])[0], Segment::Move([9.0, 5.0]));
        assert_eq!(fill_of(shapes[2]), None);
        assert_eq!(outline(shapes[3]).len(), 3);
        assert_eq!(outline(shapes[4]).len(), 4);
        assert_eq!(outline(shapes[4])[3], Segment::Close);
    }

    #[test]
    fn view_box_honours_preserve_aspect_ratio() {
        let mapped = |attributes: &str| {
            let vector = parsed(
                format!(
                    r#"<svg xmlns="http://www.w3.org/2000/svg" {attributes}><rect width="1" height="1"/></svg>"#
                )
                .as_bytes(),
            )
            .unwrap();
            pushed(&vector.ops[0])
        };
        let (meet, meet_clip) = mapped(r#"width="200" height="100" viewBox="0 0 100 100""#);
        assert_numbers(&meet, &[1.0, 0.0, 0.0, 1.0, 50.0, 0.0]);
        let (clip, even_odd) = meet_clip.unwrap();
        assert!(!even_odd);
        assert_eq!(clip[0], Segment::Move([-50.0, 0.0]));
        assert_eq!(clip[2], Segment::Line([150.0, 100.0]));
        let (slice, _) = mapped(
            r#"width="200" height="100" viewBox="0 0 100 100" preserveAspectRatio="xMidYMid slice""#,
        );
        assert_numbers(&slice, &[2.0, 0.0, 0.0, 2.0, 0.0, -50.0]);
        let (stretch, _) =
            mapped(r#"width="200" height="100" viewBox="0 0 100 100" preserveAspectRatio="none""#);
        assert_numbers(&stretch, &[2.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
        let (end, _) = mapped(
            r#"width="200" height="100" viewBox="0 0 100 100" preserveAspectRatio="xMaxYMin meet""#,
        );
        assert_numbers(&end, &[1.0, 0.0, 0.0, 1.0, 100.0, 0.0]);
        let (start, _) = mapped(
            r#"width="100" height="200" viewBox="0 0 100 100" preserveAspectRatio="xMinYMax""#,
        );
        assert_numbers(&start, &[1.0, 0.0, 0.0, 1.0, 0.0, 100.0]);
        let (offset, offset_clip) = mapped(r#"width="100" height="100" viewBox="10 10 100 100""#);
        assert_numbers(&offset, &[1.0, 0.0, 0.0, 1.0, -10.0, -10.0]);
        assert_eq!(offset_clip.unwrap().0[0], Segment::Move([10.0, 10.0]));
        let (plain, _) = mapped(r#"width="10" height="10""#);
        assert_numbers(&plain, &IDENTITY);
    }

    #[test]
    fn size_falls_back_to_the_view_box_and_converts_units() {
        let sized = |attributes: &str| {
            parsed(format!(r#"<svg xmlns="http://www.w3.org/2000/svg" {attributes}/>"#).as_bytes())
                .map(|vector| [vector.width, vector.height])
        };
        assert_eq!(sized(r#"viewBox="0 0 40 20""#), Ok([40.0, 20.0]));
        assert_eq!(
            sized(r#"width="100%" height="50%" viewBox="0,0,30,10""#),
            Ok([30.0, 10.0])
        );
        assert_eq!(sized(r#"width="2in" height="72pt""#), Ok([192.0, 96.0]));
        let metric = sized(r#"width="10mm" viewBox="0 0 10 5""#).unwrap();
        assert_numbers(&metric, &[37.795_275_590_551_18, 18.897_637_795_275_59]);
        assert_eq!(sized(r#"height="10" viewBox="0 0 20 5""#), Ok([40.0, 10.0]));
        assert_eq!(sized(""), Err(SvgError::Size));
        assert_eq!(sized(r#"width="10""#), Err(SvgError::Size));
        assert_eq!(sized(r#"viewBox="0 0 0 10""#), Err(SvgError::Size));
        assert_eq!(sized(r#"width="-5" height="5""#), Err(SvgError::Size));
        assert_eq!(sized(r#"width="1e8" height="5""#), Err(SvgError::Size));
    }

    #[test]
    fn transforms_compose_in_document_order() {
        let matrix = |attribute: &str| {
            let vector = draw(&format!(
                r#"<g transform="{attribute}"><rect width="1" height="1"/></g>"#
            ));
            pushed(&inner(&vector)[0]).0
        };
        assert_numbers(
            &matrix("translate(10 20) scale(2)"),
            &[2.0, 0.0, 0.0, 2.0, 10.0, 20.0],
        );
        assert_numbers(
            &matrix("rotate(90 10 10)"),
            &[0.0, 1.0, -1.0, 0.0, 20.0, 0.0],
        );
        assert_numbers(&matrix("skewX(45)"), &[1.0, 0.0, 1.0, 1.0, 0.0, 0.0]);
        assert_numbers(&matrix("skewY(45)"), &[1.0, 1.0, 0.0, 1.0, 0.0, 0.0]);
        assert_numbers(
            &matrix("matrix(1,2,3,4,5,6) translate(1)"),
            &[1.0, 2.0, 3.0, 4.0, 6.0, 8.0],
        );
        assert_numbers(
            &matrix("scale(2,3)rotate(-90)"),
            &[0.0, -3.0, 2.0, 0.0, 0.0, 0.0],
        );
        let nested = draw(
            r#"<g transform="scale(2)"><rect transform="translate(5)" width="1" height="1"/></g>"#,
        );
        let ops = inner(&nested);
        assert_eq!(ops.len(), 5);
        assert_numbers(&pushed(&ops[1]).0, &[1.0, 0.0, 0.0, 1.0, 5.0, 0.0]);
        assert_eq!(ops[3], Op::Pop);
        let invalid = draw(r#"<g transform="rotate(1,2)"><rect width="1" height="1"/></g>"#);
        assert_eq!(inner(&invalid).len(), 1);
        assert_eq!(
            rejected(&format!(
                r#"<g transform="{}"><rect width="1" height="1"/></g>"#,
                "scale(1e7) ".repeat(50)
            )),
            SvgError::Number
        );
    }

    #[test]
    #[expect(
        clippy::literal_string_with_formatting_args,
        reason = "CSS rule bodies use braces"
    )]
    fn style_declarations_override_attributes_and_inherit() {
        let vector = draw(
            r#"<g fill="red" stroke="blue" stroke-width="3" style="fill:#00f"><rect width="1" height="1"/><rect width="1" height="1" fill="green" style="fill: rgb(0, 100%, 0) !important"/></g>"#,
        );
        let shapes = painted(&vector);
        assert_eq!(fill_of(shapes[0]), Some(Fill::Solid(0x0000_00ff)));
        let stroke = stroke_of(shapes[0]).unwrap();
        assert_eq!(stroke.color, Fill::Solid(0x0000_00ff));
        assert!(near(stroke.width, 3.0));
        assert_eq!(fill_of(shapes[1]), Some(Fill::Solid(0x0000_ff00)));
        let styled = draw(
            r#"<style>/* brand */ .brand{fill:#123456} rect{stroke:black} #special{fill:#abcdef} @media print { .brand { fill: red } } a > b {fill:red}</style><rect class="brand" fill="red" width="1" height="1"/><rect id="special" class="brand" width="1" height="1"/><rect class="other brand" style="fill:white" width="1" height="1"/>"#,
        );
        let ruled = painted(&styled);
        assert_eq!(fill_of(ruled[0]), Some(Fill::Solid(0x0012_3456)));
        assert_eq!(fill_of(ruled[1]), Some(Fill::Solid(0x00ab_cdef)));
        assert_eq!(fill_of(ruled[2]), Some(Fill::Solid(0x00ff_ffff)));
        assert!(
            ruled
                .iter()
                .all(|op| stroke_of(op).map(|line| line.color) == Some(Fill::Solid(0)))
        );
    }

    #[test]
    fn opacity_visibility_and_stroke_properties_apply() {
        let vector = draw(
            r##"<g opacity="0.5"><rect fill-opacity="0.5" stroke="red" stroke-opacity="50%" width="1" height="1"/></g><g style="display:none"><rect width="1" height="1"/></g><rect display="none" width="1" height="1"/><g visibility="hidden"><rect width="1" height="1"/><rect visibility="visible" width="2" height="2"/></g><g color="#ff0000"><rect fill="currentColor" width="1" height="1"/></g><rect fill="none" width="1" height="1"/><rect fill="none" stroke="red" stroke-linecap="round" stroke-linejoin="bevel" stroke-miterlimit="10" stroke-dasharray="1 2 3" fill-rule="evenodd" width="1" height="1"/>"##,
        );
        let ops = inner(&vector);
        assert_eq!(ops.len(), 4);
        let Op::Path {
            fill_alpha,
            stroke_alpha,
            ..
        } = &ops[0]
        else {
            panic!("expected a path");
        };
        assert!(near(*fill_alpha, 0.25) && near(*stroke_alpha, 0.25));
        assert_eq!(outline(&ops[1])[2], Segment::Line([2.0, 2.0]));
        assert_eq!(fill_of(&ops[2]), Some(Fill::Solid(0x00ff_0000)));
        let stroke = stroke_of(&ops[3]).unwrap();
        assert_eq!((stroke.cap, stroke.join), (1, 2));
        assert!(near(stroke.miter, 10.0));
        assert_numbers(&stroke.dash, &[1.0, 2.0, 3.0, 1.0, 2.0, 3.0]);
        let Op::Path { even_odd, fill, .. } = &ops[3] else {
            panic!("expected a path");
        };
        assert!(*even_odd && fill.is_none());
    }

    #[test]
    fn colors_cover_hex_functional_and_named_forms() {
        assert_eq!(color("#abc"), Some(0x00aa_bbcc));
        assert_eq!(color("#A1B2C3"), Some(0x00a1_b2c3));
        assert_eq!(color("#a1b2c3ff"), Some(0x00a1_b2c3));
        assert_eq!(color("rgb(255, 0, 128)"), Some(0x00ff_0080));
        assert_eq!(color("rgb(100%,0%,50%)"), Some(0x00ff_0080));
        assert_eq!(color("rgba(1 2 3 / 0.5)"), Some(0x0001_0203));
        assert_eq!(color("rebeccapurple"), Some(0x0066_3399));
        assert_eq!(color("DarkSlateGrey"), Some(0x002f_4f4f));
        assert_eq!(color("#12"), None);
        assert_eq!(color("#ggg"), None);
        assert_eq!(color("#+12"), None);
        assert_eq!(color("notacolor"), None);
        assert_eq!(color("rgb(1,2)"), None);
        let names: Vec<_> = NAMED_COLOR_NAMES.split(',').collect();
        assert_eq!(names.len(), 148);
        assert_eq!(NAMED_COLOR_RGB.len(), 148);
        assert!(
            names
                .windows(2)
                .all(|pair| matches!(pair, [first, second] if first < second))
        );
        let entity = draw(
            r#"<rect fill="&#x23;ff0000" width="1" height="1"/><rect fill="&#35;00ff00" stroke="&quot;" width="1" height="1"/>"#,
        );
        assert_eq!(fill_of(&inner(&entity)[0]), Some(Fill::Solid(0x00ff_0000)));
        assert_eq!(fill_of(&inner(&entity)[1]), Some(Fill::Solid(0x0000_ff00)));
    }

    #[test]
    fn gradients_default_to_object_bounding_box_units() {
        let vector = draw(
            r#"<defs><linearGradient id="fade"><stop offset="0" stop-color="red"/><stop offset="100%" style="stop-color:#0000ff"/></linearGradient></defs><rect x="10" y="20" width="100" height="50" fill="url(#fade)"/><rect x="10" y="20" width="100" height="50" fill="url('#fade')"/>"#,
        );
        assert_eq!(vector.gradients.len(), 1);
        let gradient = &vector.gradients[0];
        assert_eq!(gradient.coords, [0.0, 0.0, 1.0, 0.0, 0.0, 0.0]);
        assert_numbers(
            &gradient.matrix.unwrap(),
            &[100.0, 0.0, 0.0, 50.0, 10.0, 20.0],
        );
        assert_eq!(
            gradient.stops,
            vec![
                Stop {
                    color: 0x00ff_0000,
                    offset: 0.0,
                    opacity: 1.0,
                },
                Stop {
                    color: 0x0000_00ff,
                    offset: 1.0,
                    opacity: 1.0,
                },
            ]
        );
        assert!(
            painted(&vector)
                .iter()
                .all(|op| fill_of(op) == Some(Fill::Gradient(0)))
        );
    }

    #[test]
    fn gradients_inherit_references_and_fall_back() {
        let vector = draw(
            r##"<defs><linearGradient id="base"><stop offset="0.2" stop-color="#111111"/><stop offset="0.1" stop-color="#222222"/></linearGradient><radialGradient id="glow" href="#base" gradientUnits="userSpaceOnUse" cx="50" cy="50" r="40" fx="40" gradientTransform="translate(5 0)"/><linearGradient id="solo"><stop offset="0.5" stop-color="lime"/></linearGradient><linearGradient id="empty"/></defs><circle cx="50" cy="50" r="40" fill="url(#glow)" stroke="url(#solo)"/><rect width="10" height="10" fill="url(#missing) #ff00ff"/><rect width="10" height="10" fill="url(#missing)"/><rect width="10" height="10" fill="url(#empty)"/><line x1="0" y1="0" x2="10" y2="0" stroke="url(#base)"/>"##,
        );
        let shapes = painted(&vector);
        assert_eq!(shapes.len(), 2);
        assert_eq!(vector.gradients.len(), 1);
        let gradient = &vector.gradients[0];
        assert_eq!(gradient.coords, [50.0, 50.0, 40.0, 40.0, 50.0, 0.0]);
        assert_numbers(&gradient.matrix.unwrap(), &[1.0, 0.0, 0.0, 1.0, 5.0, 0.0]);
        assert_numbers(
            &gradient
                .stops
                .iter()
                .map(|stop| stop.offset)
                .collect::<Vec<_>>(),
            &[0.2, 0.2],
        );
        assert_eq!(
            stroke_of(shapes[0]).unwrap().color,
            Fill::Solid(0x0000_ff00)
        );
        assert_eq!(fill_of(shapes[1]), Some(Fill::Solid(0x00ff_00ff)));
    }

    #[test]
    fn gradient_count_is_bounded() {
        let rects = (0..300)
            .map(|index| format!(r#"<rect x="{index}" width="1" height="1" fill="url(#fade)"/>"#))
            .collect::<Vec<_>>()
            .concat();
        assert_eq!(
            rejected(&format!(
                r#"<linearGradient id="fade"><stop offset="0" stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient>{rects}"#
            )),
            SvgError::GradientLimit
        );
    }

    #[test]
    fn clip_paths_wrap_the_clipped_element() {
        let vector = draw(
            r#"<clipPath id="window"><circle cx="50" cy="50" r="10"/><rect width="5" height="5" transform="translate(1 1)"/></clipPath><rect width="100" height="100" fill="red" clip-path="url(#window)"/>"#,
        );
        assert_eq!(vector.ops.len(), 5);
        let (transform, clip) = pushed(&vector.ops[1]);
        assert_numbers(&transform, &IDENTITY);
        let (segments, even_odd) = clip.unwrap();
        assert!(!even_odd);
        assert_eq!(segments.len(), 11);
        assert_eq!(segments[6], Segment::Move([1.0, 1.0]));
        assert_eq!(vector.ops[3], Op::Pop);
    }

    #[test]
    fn clip_paths_support_bounding_box_units_rules_and_absence() {
        let bounded = draw(
            r#"<clipPath id="half" clipPathUnits="objectBoundingBox"><rect width="0.5" height="1"/></clipPath><rect x="10" y="10" width="40" height="20" clip-path="url(#half)"/>"#,
        );
        let (segments, _) = pushed(&inner(&bounded)[0]).1.unwrap();
        assert_eq!(segments[0], Segment::Move([10.0, 10.0]));
        assert_eq!(segments[1], Segment::Line([30.0, 10.0]));
        assert_eq!(segments[2], Segment::Line([30.0, 30.0]));
        let rule = draw(
            r#"<clipPath id="eo"><path clip-rule="evenodd" d="M0 0H10V10Z"/></clipPath><g clip-path="url(#eo)"><rect width="1" height="1"/><rect width="2" height="2"/></g>"#,
        );
        assert_eq!(inner(&rule).len(), 4);
        assert!(pushed(&inner(&rule)[0]).1.unwrap().1);
        let empty = draw(
            r#"<clipPath id="nothing"/><rect width="1" height="1" clip-path="url(#nothing)"/>"#,
        );
        let nothing: &[Op] = &[];
        assert_eq!(inner(&empty), nothing);
        let missing = draw(r#"<rect width="1" height="1" clip-path="url(#gone)"/>"#);
        assert_eq!(inner(&missing).len(), 1);
        assert_eq!(
            rejected(
                r#"<clipPath id="words"><text>A</text></clipPath><rect width="1" height="1" clip-path="url(#words)"/>"#
            ),
            SvgError::Text
        );
    }

    #[test]
    fn use_elements_translate_inherit_and_detect_cycles() {
        let vector = draw(
            r##"<defs><rect id="tile" width="10" height="10" fill="red"/><rect id="plain" width="10" height="10"/></defs><use href="#tile" x="5" y="6"/><use xlink:href="#plain" transform="scale(2)" fill="blue"/><use href="#nothing"/>"##,
        );
        let ops = inner(&vector);
        assert_eq!(ops.len(), 6);
        assert_numbers(&pushed(&ops[0]).0, &[1.0, 0.0, 0.0, 1.0, 5.0, 6.0]);
        assert_eq!(fill_of(&ops[1]), Some(Fill::Solid(0x00ff_0000)));
        assert_numbers(&pushed(&ops[3]).0, &[2.0, 0.0, 0.0, 2.0, 0.0, 0.0]);
        assert_eq!(fill_of(&ops[4]), Some(Fill::Solid(0x0000_00ff)));
        assert_eq!(
            rejected(r##"<g id="loop"><use href="#loop"/></g>"##),
            SvgError::Reference
        );
        assert_eq!(
            rejected(
                r##"<defs><g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g></defs><use href="#a"/>"##
            ),
            SvgError::Reference
        );
        let symbol = draw(
            r##"<symbol id="icon" viewBox="0 0 10 10"><rect width="10" height="10"/></symbol><use href="#icon" width="20" height="20"/>"##,
        );
        let symbol_ops = inner(&symbol);
        assert_eq!(symbol_ops.len(), 3);
        assert_numbers(&pushed(&symbol_ops[0]).0, &[2.0, 0.0, 0.0, 2.0, 0.0, 0.0]);
    }

    #[test]
    fn use_expansion_is_budgeted() {
        let levels = (1_i32..8)
            .map(|level| {
                let previous = level.saturating_sub(1);
                let uses = format!(r##"<use href="#level{previous}"/>"##).repeat(10);
                format!(r#"<g id="level{level}">{uses}</g>"#)
            })
            .collect::<Vec<_>>()
            .concat();
        assert_eq!(
            rejected(&format!(
                r##"<defs><g id="level0"><rect width="1" height="1"/></g>{levels}</defs><use href="#level7"/>"##
            )),
            SvgError::ElementLimit
        );
    }

    #[test]
    fn non_painting_metadata_and_definitions_are_skipped() {
        let vector = draw(
            r#"<title>Logo</title><desc>d</desc><metadata><rdf:RDF xmlns:rdf="r">x</rdf:RDF></metadata><symbol id="s"><rect width="1" height="1"/></symbol><linearGradient id="g"/><rect width="1" height="1" mask="none" filter="none" marker-end="none"/>"#,
        );
        assert_eq!(inner(&vector).len(), 1);
    }

    #[test]
    fn unsupported_features_are_rejected() {
        assert_eq!(
            rejected(
                r#"<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>"#
            ),
            SvgError::Unsupported(UnsupportedFeature::ForeignObject)
        );
        assert_eq!(
            rejected(
                r#"<mask id="m"><rect width="1" height="1"/></mask><rect width="1" height="1"/>"#
            ),
            SvgError::Unsupported(UnsupportedFeature::Mask)
        );
        assert_eq!(
            rejected(
                r#"<defs><mask id="m"><rect width="1" height="1"/></mask></defs><rect width="1" height="1"/>"#
            ),
            SvgError::Unsupported(UnsupportedFeature::Mask)
        );
        assert_eq!(
            rejected(r#"<rect width="1" height="1" mask="url(#m)"/>"#),
            SvgError::Unsupported(UnsupportedFeature::Mask)
        );
        assert_eq!(
            rejected(r#"<filter id="f"/>"#),
            SvgError::Unsupported(UnsupportedFeature::Filter)
        );
        assert_eq!(
            rejected(r#"<rect width="1" height="1" filter="url(#f)"/>"#),
            SvgError::Unsupported(UnsupportedFeature::Filter)
        );
        assert_eq!(
            rejected(r#"<rect width="1" height="1" style="filter: url(#f)"/>"#),
            SvgError::Unsupported(UnsupportedFeature::Filter)
        );
        assert_eq!(
            rejected(r#"<pattern id="p"><rect width="1" height="1"/></pattern>"#),
            SvgError::Unsupported(UnsupportedFeature::Pattern)
        );
        assert_eq!(
            rejected(
                r#"<defs><pattern id="p"><rect width="1" height="1"/></pattern></defs><rect width="1" height="1" fill="url(#p)"/>"#
            ),
            SvgError::Unsupported(UnsupportedFeature::Pattern)
        );
        assert_eq!(
            rejected(r#"<marker id="k"><path d="M0 0L1 1"/></marker>"#),
            SvgError::Unsupported(UnsupportedFeature::Marker)
        );
        assert_eq!(
            rejected(r#"<path d="M0 0L1 1" marker-end="url(#k)"/>"#),
            SvgError::Unsupported(UnsupportedFeature::Marker)
        );
        assert_eq!(
            rejected(r#"<script>alert(1)</script><rect width="1" height="1"/>"#),
            SvgError::Unsupported(UnsupportedFeature::Script)
        );
    }

    #[test]
    fn xml_tokenizer_handles_prologs_comments_and_namespaces() {
        let source = "\u{feff}<?xml version=\"1.0\"?>\n<!DOCTYPE svg PUBLIC \"-//W3C//DTD SVG 1.1//EN\" \"x.dtd\">\n<!-- a > b -->\n<svg:svg xmlns:svg=\"http://www.w3.org/2000/svg\" width='4' height='4'><svg:rect width='1' height='1'/><!-- <rect/> --></svg:svg>\n";
        let vector = parsed(source.as_bytes()).unwrap();
        assert_eq!(painted(&vector).len(), 1);
        let nested = draw(
            r#"<svg x="10" y="10" width="20" height="20" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>"#,
        );
        assert_numbers(
            &pushed(&inner(&nested)[0]).0,
            &[2.0, 0.0, 0.0, 2.0, 10.0, 10.0],
        );
    }

    #[test]
    fn hostile_documents_are_rejected() {
        let root = |body: &str| parsed(body.as_bytes()).unwrap_err();
        assert_eq!(rejected("<text>Hi</text>"), SvgError::Text);
        assert_eq!(rejected("<g><tspan/></g>"), SvgError::Text);
        assert_eq!(
            rejected(r#"<image href="x.png" width="1" height="1"/>"#),
            SvgError::Unsupported(UnsupportedFeature::Image)
        );
        assert_eq!(
            root(
                r#"<!DOCTYPE svg [<!ENTITY a "b">]><svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>"#
            ),
            SvgError::Entity
        );
        assert_eq!(
            rejected(r#"<rect fill="&custom;" width="1" height="1"/>"#),
            SvgError::Malformed
        );
        assert_eq!(
            rejected(&format!("{}{}", "<g>".repeat(100), "</g>".repeat(100))),
            SvgError::Depth
        );
        assert_eq!(rejected(&"<rect/>".repeat(20_001)), SvgError::ElementLimit);
        assert_eq!(rejected("<g>"), SvgError::Malformed);
        assert_eq!(rejected("<g></h>"), SvgError::Malformed);
        assert_eq!(rejected("<rect width=1/>"), SvgError::Malformed);
        assert_eq!(rejected("<!ELEMENT x>"), SvgError::Malformed);
        assert_eq!(
            root("hello<svg width='1' height='1'/>"),
            SvgError::Malformed
        );
        assert_eq!(
            root("<svg width='1' height='1'/><svg width='1' height='1'/>"),
            SvgError::Malformed
        );
        assert_eq!(root(""), SvgError::MissingRoot);
        assert_eq!(root("<!-- only -->"), SvgError::MissingRoot);
        assert_eq!(root("<html/>"), SvgError::MissingRoot);
        assert_eq!(parsed(&[0x3c, 0xff, 0xfe]), Err(SvgError::Encoding));
        assert_eq!(
            parsed(&vec![b' '; MAX_SOURCE.saturating_add(1)]),
            Err(SvgError::SourceLimit)
        );
        let points = "0 0 ".repeat(200_001);
        assert_eq!(
            rejected(&format!(r#"<polyline points="{points}" stroke="red"/>"#)),
            SvgError::PathLimit
        );
        let rules = ".a{fill:red}".repeat(1100);
        assert_eq!(
            rejected(&format!("<style>{rules}</style>")),
            SvgError::StyleLimit
        );
    }

    #[test]
    fn error_messages_are_stable_and_distinct() {
        assert_eq!(NAMED_COLOR_NAMES.split(',').count(), NAMED_COLOR_RGB.len());
        let all = [
            SvgError::Depth,
            SvgError::ElementLimit,
            SvgError::Encoding,
            SvgError::Entity,
            SvgError::Unsupported(UnsupportedFeature::Filter),
            SvgError::Unsupported(UnsupportedFeature::ForeignObject),
            SvgError::GradientLimit,
            SvgError::Unsupported(UnsupportedFeature::Image),
            SvgError::Malformed,
            SvgError::Unsupported(UnsupportedFeature::Marker),
            SvgError::Unsupported(UnsupportedFeature::Mask),
            SvgError::MissingRoot,
            SvgError::Number,
            SvgError::Path,
            SvgError::PathLimit,
            SvgError::Unsupported(UnsupportedFeature::Pattern),
            SvgError::Reference,
            SvgError::Unsupported(UnsupportedFeature::Script),
            SvgError::Size,
            SvgError::SourceLimit,
            SvgError::StyleLimit,
            SvgError::Text,
        ];
        let mut messages: Vec<_> = all.iter().map(ToString::to_string).collect();
        assert!(messages.iter().all(|message| message.starts_with("SVG ")));
        messages.sort_unstable();
        messages.dedup();
        assert_eq!(messages.len(), all.len());
        assert_eq!(
            SvgError::Text.to_string(),
            "SVG text is not supported; convert text to paths"
        );
    }

    #[test]
    fn realistic_logos_produce_expected_display_lists() {
        let acme = parsed(ACME.as_bytes()).unwrap();
        assert_eq!(acme.ops.len(), 9);
        assert_eq!(painted(&acme).len(), 5);
        assert_eq!(acme.gradients.len(), 1);
        assert_eq!((acme.width, acme.height), (240.0, 64.0));
        assert_eq!(fill_of(&acme.ops[1]), Some(Fill::Gradient(0)));
        assert_numbers(
            &acme.gradients[0].matrix.unwrap(),
            &[56.0, 0.0, 0.0, 56.0, 4.0, 4.0],
        );
        assert_numbers(&pushed(&acme.ops[3]).0, &[1.0, 0.0, 0.0, 1.0, 72.0, 18.0]);
        assert_eq!(fill_of(&acme.ops[4]), Some(Fill::Solid(0x001d_1d1f)));

        let illustrator = parsed(ILLUSTRATOR.as_bytes()).unwrap();
        assert_eq!(illustrator.ops.len(), 7);
        assert_eq!((illustrator.width, illustrator.height), (200.0, 80.0));
        let shapes = painted(&illustrator);
        assert_eq!(fill_of(shapes[0]), Some(Fill::Solid(0x0000_57b8)));
        assert_eq!(outline(shapes[0]).len(), 10);
        let star = stroke_of(shapes[1]).unwrap();
        assert_eq!(star.color, Fill::Solid(0x0000_3a7a));
        assert!(near(star.width, 2.0) && near(star.miter, 10.0));
        assert_eq!(outline(shapes[1]).len(), 11);
        assert_eq!(fill_of(shapes[4]), None);
        assert_eq!(stroke_of(shapes[4]).unwrap().cap, 1);

        let inkscape = parsed(INKSCAPE.as_bytes()).unwrap();
        assert_eq!(inkscape.ops.len(), 15);
        assert_eq!(painted(&inkscape).len(), 5);
        assert_eq!(inkscape.gradients.len(), 1);
        assert_numbers(
            &[inkscape.width, inkscape.height],
            &[241.889_763_779_527_56, 120.944_881_889_763_78],
        );
        assert_eq!(
            inkscape.gradients[0].coords,
            [16.0, 16.0, 14.0, 12.0, 12.0, 0.0]
        );
        let (_, clip) = pushed(&inkscape.ops[1]);
        assert_eq!(clip.unwrap().0.len(), 10);
        assert_eq!(fill_of(&inkscape.ops[5]), Some(Fill::Solid(0x00ff_ffff)));
        assert_numbers(
            &pushed(&inkscape.ops[7]).0,
            &[1.0, 0.0, 0.0, 1.0, 18.0, 14.0],
        );
    }

    #[test]
    fn mutated_documents_never_panic() {
        let corpus = [
            ACME,
            ILLUSTRATOR,
            INKSCAPE,
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><path d="M0 0a1 1 0 011 1zm2 2q1 1 2 0t2 0s1 1 2 0"/><use href="#a"/><g id="a" clip-path="url(#c)"><clipPath id="c" clipPathUnits="objectBoundingBox"><rect width=".5" height=".5"/></clipPath><ellipse rx="2" ry="1"/></g></svg>"##,
        ];
        let tokens: [&[u8]; 14] = [
            b"<g>",
            b"</g>",
            b"<",
            b">",
            b"\"",
            b"&#",
            b"url(#",
            b"1e9",
            b"M",
            b"<use href='#a'/>",
            b"<![CDATA[",
            b"-.5e-",
            b"<!DOCTYPE x [",
            b"\xff",
        ];
        let mut seed = 0x2545_f491_4f6c_dd1d_u64;
        let mut random = |bound: usize| -> usize {
            seed ^= seed << 13_u32;
            seed ^= seed >> 7_u32;
            seed ^= seed << 17_u32;
            usize::try_from(seed)
                .unwrap_or_default()
                .checked_rem(bound.max(1))
                .unwrap_or_default()
        };
        let started = Instant::now();
        let mut accepted = 0_usize;
        let mut refused = 0_usize;
        for _ in 0..20_000 {
            let mut bytes = corpus[random(corpus.len())].as_bytes().to_vec();
            for _ in 0..=random(3) {
                let at = random(bytes.len().saturating_add(1));
                match random(5) {
                    0 => {
                        if let Some(byte) = bytes.get_mut(at) {
                            *byte ^= 1_u8 << random(8);
                        }
                    }
                    1 => bytes.truncate(at),
                    2 => {
                        let stop = at.saturating_add(random(64)).min(bytes.len());
                        let chunk = bytes[at.min(stop)..stop].to_vec();
                        insert(&mut bytes, at, &chunk);
                    }
                    3 => insert(&mut bytes, at, "<g>".repeat(random(80)).as_bytes()),
                    _ => insert(&mut bytes, at, tokens[random(tokens.len())]),
                }
            }
            match parsed(&bytes) {
                Ok(_) => accepted = accepted.saturating_add(1),
                Err(_) => refused = refused.saturating_add(1),
            }
        }
        assert!(accepted > 0 && refused > 0);
        assert!(started.elapsed() < Duration::from_secs(120));
    }
}
