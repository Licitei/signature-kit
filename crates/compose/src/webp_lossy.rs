#![expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    reason = "VP8 macroblock geometry, work-buffer offsets and probability indices are bounded by the frame header"
)]

use core::array;

use signature_kit_pdf_core::failure::{Failure, Outcome};

const AC_TABLE: [u16; 128] = [
    4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28,
    29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52,
    53, 54, 55, 56, 57, 58, 60, 62, 64, 66, 68, 70, 72, 74, 76, 78, 80, 82, 84, 86, 88, 90, 92, 94,
    96, 98, 100, 102, 104, 106, 108, 110, 112, 114, 116, 119, 122, 125, 128, 131, 134, 137, 140,
    143, 146, 149, 152, 155, 158, 161, 164, 167, 170, 173, 177, 181, 185, 189, 193, 197, 201, 205,
    209, 213, 217, 221, 225, 229, 234, 239, 245, 249, 254, 259, 264, 269, 274, 279, 284,
];
const BANDS: [u8; 17] = [0, 1, 2, 3, 6, 4, 5, 6, 6, 6, 6, 6, 6, 6, 6, 7, 0];
static BMODE_PROBS: [[[u8; 9]; 10]; 10] = [
    [
        [231, 120, 48, 89, 115, 113, 120, 152, 112],
        [152, 179, 64, 126, 170, 118, 46, 70, 95],
        [175, 69, 143, 80, 85, 82, 72, 155, 103],
        [56, 58, 10, 171, 218, 189, 17, 13, 152],
        [144, 71, 10, 38, 171, 213, 144, 34, 26],
        [114, 26, 17, 163, 44, 195, 21, 10, 173],
        [121, 24, 80, 195, 26, 62, 44, 64, 85],
        [170, 46, 55, 19, 136, 160, 33, 206, 71],
        [63, 20, 8, 114, 114, 208, 12, 9, 226],
        [81, 40, 11, 96, 182, 84, 29, 16, 36],
    ],
    [
        [134, 183, 89, 137, 98, 101, 106, 165, 148],
        [72, 187, 100, 130, 157, 111, 32, 75, 80],
        [66, 102, 167, 99, 74, 62, 40, 234, 128],
        [41, 53, 9, 178, 241, 141, 26, 8, 107],
        [104, 79, 12, 27, 217, 255, 87, 17, 7],
        [74, 43, 26, 146, 73, 166, 49, 23, 157],
        [65, 38, 105, 160, 51, 52, 31, 115, 128],
        [87, 68, 71, 44, 114, 51, 15, 186, 23],
        [47, 41, 14, 110, 182, 183, 21, 17, 194],
        [66, 45, 25, 102, 197, 189, 23, 18, 22],
    ],
    [
        [88, 88, 147, 150, 42, 46, 45, 196, 205],
        [43, 97, 183, 117, 85, 38, 35, 179, 61],
        [39, 53, 200, 87, 26, 21, 43, 232, 171],
        [56, 34, 51, 104, 114, 102, 29, 93, 77],
        [107, 54, 32, 26, 51, 1, 81, 43, 31],
        [39, 28, 85, 171, 58, 165, 90, 98, 64],
        [34, 22, 116, 206, 23, 34, 43, 166, 73],
        [68, 25, 106, 22, 64, 171, 36, 225, 114],
        [34, 19, 21, 102, 132, 188, 16, 76, 124],
        [62, 18, 78, 95, 85, 57, 50, 48, 51],
    ],
    [
        [193, 101, 35, 159, 215, 111, 89, 46, 111],
        [60, 148, 31, 172, 219, 228, 21, 18, 111],
        [112, 113, 77, 85, 179, 255, 38, 120, 114],
        [40, 42, 1, 196, 245, 209, 10, 25, 109],
        [100, 80, 8, 43, 154, 1, 51, 26, 71],
        [88, 43, 29, 140, 166, 213, 37, 43, 154],
        [61, 63, 30, 155, 67, 45, 68, 1, 209],
        [142, 78, 78, 16, 255, 128, 34, 197, 171],
        [41, 40, 5, 102, 211, 183, 4, 1, 221],
        [51, 50, 17, 168, 209, 192, 23, 25, 82],
    ],
    [
        [125, 98, 42, 88, 104, 85, 117, 175, 82],
        [95, 84, 53, 89, 128, 100, 113, 101, 45],
        [75, 79, 123, 47, 51, 128, 81, 171, 1],
        [57, 17, 5, 71, 102, 57, 53, 41, 49],
        [115, 21, 2, 10, 102, 255, 166, 23, 6],
        [38, 33, 13, 121, 57, 73, 26, 1, 85],
        [41, 10, 67, 138, 77, 110, 90, 47, 114],
        [101, 29, 16, 10, 85, 128, 101, 196, 26],
        [57, 18, 10, 102, 102, 213, 34, 20, 43],
        [117, 20, 15, 36, 163, 128, 68, 1, 26],
    ],
    [
        [138, 31, 36, 171, 27, 166, 38, 44, 229],
        [67, 87, 58, 169, 82, 115, 26, 59, 179],
        [63, 59, 90, 180, 59, 166, 93, 73, 154],
        [40, 40, 21, 116, 143, 209, 34, 39, 175],
        [57, 46, 22, 24, 128, 1, 54, 17, 37],
        [47, 15, 16, 183, 34, 223, 49, 45, 183],
        [46, 17, 33, 183, 6, 98, 15, 32, 183],
        [65, 32, 73, 115, 28, 128, 23, 128, 205],
        [40, 3, 9, 115, 51, 192, 18, 6, 223],
        [87, 37, 9, 115, 59, 77, 64, 21, 47],
    ],
    [
        [104, 55, 44, 218, 9, 54, 53, 130, 226],
        [64, 90, 70, 205, 40, 41, 23, 26, 57],
        [54, 57, 112, 184, 5, 41, 38, 166, 213],
        [30, 34, 26, 133, 152, 116, 10, 32, 134],
        [75, 32, 12, 51, 192, 255, 160, 43, 51],
        [39, 19, 53, 221, 26, 114, 32, 73, 255],
        [31, 9, 65, 234, 2, 15, 1, 118, 73],
        [88, 31, 35, 67, 102, 85, 55, 186, 85],
        [56, 21, 23, 111, 59, 205, 45, 37, 192],
        [55, 38, 70, 124, 73, 102, 1, 34, 98],
    ],
    [
        [102, 61, 71, 37, 34, 53, 31, 243, 192],
        [69, 60, 71, 38, 73, 119, 28, 222, 37],
        [68, 45, 128, 34, 1, 47, 11, 245, 171],
        [62, 17, 19, 70, 146, 85, 55, 62, 70],
        [75, 15, 9, 9, 64, 255, 184, 119, 16],
        [37, 43, 37, 154, 100, 163, 85, 160, 1],
        [63, 9, 92, 136, 28, 64, 32, 201, 85],
        [86, 6, 28, 5, 64, 255, 25, 248, 1],
        [56, 8, 17, 132, 137, 255, 55, 116, 128],
        [58, 15, 20, 82, 135, 57, 26, 121, 40],
    ],
    [
        [164, 50, 31, 137, 154, 133, 25, 35, 218],
        [51, 103, 44, 131, 131, 123, 31, 6, 158],
        [86, 40, 64, 135, 148, 224, 45, 183, 128],
        [22, 26, 17, 131, 240, 154, 14, 1, 209],
        [83, 12, 13, 54, 192, 255, 68, 47, 28],
        [45, 16, 21, 91, 64, 222, 7, 1, 197],
        [56, 21, 39, 155, 60, 138, 23, 102, 213],
        [85, 26, 85, 85, 128, 128, 32, 146, 171],
        [18, 11, 7, 63, 144, 171, 4, 4, 246],
        [35, 27, 10, 146, 174, 171, 12, 26, 128],
    ],
    [
        [190, 80, 35, 99, 180, 80, 126, 54, 45],
        [85, 126, 47, 87, 176, 51, 41, 20, 32],
        [101, 75, 128, 139, 118, 146, 116, 128, 85],
        [56, 41, 15, 176, 236, 85, 37, 9, 62],
        [146, 36, 19, 30, 171, 255, 97, 27, 20],
        [71, 30, 17, 119, 118, 255, 17, 18, 138],
        [101, 38, 60, 138, 55, 70, 43, 26, 142],
        [138, 45, 61, 62, 219, 1, 81, 188, 64],
        [32, 41, 20, 117, 151, 142, 20, 21, 163],
        [112, 19, 12, 61, 195, 128, 48, 4, 24],
    ],
];
const BMODE_TREE: [i8; 18] = [
    0, 2, -1, 4, -2, 6, 8, 12, -3, 10, -5, -6, -4, 14, -7, 16, -8, -9,
];
const CATEGORY_3: [u8; 3] = [173, 148, 140];
const CATEGORY_4: [u8; 4] = [176, 155, 140, 135];
const CATEGORY_5: [u8; 5] = [180, 157, 141, 134, 130];
const CATEGORY_6: [u8; 11] = [254, 254, 243, 230, 196, 177, 153, 140, 133, 130, 129];
const CHROMA_ORIGIN: usize = CHROMA_STRIDE + 4;
const CHROMA_STRIDE: usize = 16;
static COEFF_PROBS: Probabilities = [
    [
        [
            [128, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128],
            [128, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128],
            [128, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128],
        ],
        [
            [253, 136, 254, 255, 228, 219, 128, 128, 128, 128, 128],
            [189, 129, 242, 255, 227, 213, 255, 219, 128, 128, 128],
            [106, 126, 227, 252, 214, 209, 255, 255, 128, 128, 128],
        ],
        [
            [1, 98, 248, 255, 236, 226, 255, 255, 128, 128, 128],
            [181, 133, 238, 254, 221, 234, 255, 154, 128, 128, 128],
            [78, 134, 202, 247, 198, 180, 255, 219, 128, 128, 128],
        ],
        [
            [1, 185, 249, 255, 243, 255, 128, 128, 128, 128, 128],
            [184, 150, 247, 255, 236, 224, 128, 128, 128, 128, 128],
            [77, 110, 216, 255, 236, 230, 128, 128, 128, 128, 128],
        ],
        [
            [1, 101, 251, 255, 241, 255, 128, 128, 128, 128, 128],
            [170, 139, 241, 252, 236, 209, 255, 255, 128, 128, 128],
            [37, 116, 196, 243, 228, 255, 255, 255, 128, 128, 128],
        ],
        [
            [1, 204, 254, 255, 245, 255, 128, 128, 128, 128, 128],
            [207, 160, 250, 255, 238, 128, 128, 128, 128, 128, 128],
            [102, 103, 231, 255, 211, 171, 128, 128, 128, 128, 128],
        ],
        [
            [1, 152, 252, 255, 240, 255, 128, 128, 128, 128, 128],
            [177, 135, 243, 255, 234, 225, 128, 128, 128, 128, 128],
            [80, 129, 211, 255, 194, 224, 128, 128, 128, 128, 128],
        ],
        [
            [1, 1, 255, 128, 128, 128, 128, 128, 128, 128, 128],
            [246, 1, 255, 128, 128, 128, 128, 128, 128, 128, 128],
            [255, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128],
        ],
    ],
    [
        [
            [198, 35, 237, 223, 193, 187, 162, 160, 145, 155, 62],
            [131, 45, 198, 221, 172, 176, 220, 157, 252, 221, 1],
            [68, 47, 146, 208, 149, 167, 221, 162, 255, 223, 128],
        ],
        [
            [1, 149, 241, 255, 221, 224, 255, 255, 128, 128, 128],
            [184, 141, 234, 253, 222, 220, 255, 199, 128, 128, 128],
            [81, 99, 181, 242, 176, 190, 249, 202, 255, 255, 128],
        ],
        [
            [1, 129, 232, 253, 214, 197, 242, 196, 255, 255, 128],
            [99, 121, 210, 250, 201, 198, 255, 202, 128, 128, 128],
            [23, 91, 163, 242, 170, 187, 247, 210, 255, 255, 128],
        ],
        [
            [1, 200, 246, 255, 234, 255, 128, 128, 128, 128, 128],
            [109, 178, 241, 255, 231, 245, 255, 255, 128, 128, 128],
            [44, 130, 201, 253, 205, 192, 255, 255, 128, 128, 128],
        ],
        [
            [1, 132, 239, 251, 219, 209, 255, 165, 128, 128, 128],
            [94, 136, 225, 251, 218, 190, 255, 255, 128, 128, 128],
            [22, 100, 174, 245, 186, 161, 255, 199, 128, 128, 128],
        ],
        [
            [1, 182, 249, 255, 232, 235, 128, 128, 128, 128, 128],
            [124, 143, 241, 255, 227, 234, 128, 128, 128, 128, 128],
            [35, 77, 181, 251, 193, 211, 255, 205, 128, 128, 128],
        ],
        [
            [1, 157, 247, 255, 236, 231, 255, 255, 128, 128, 128],
            [121, 141, 235, 255, 225, 227, 255, 255, 128, 128, 128],
            [45, 99, 188, 251, 195, 217, 255, 224, 128, 128, 128],
        ],
        [
            [1, 1, 251, 255, 213, 255, 128, 128, 128, 128, 128],
            [203, 1, 248, 255, 255, 128, 128, 128, 128, 128, 128],
            [137, 1, 177, 255, 224, 255, 128, 128, 128, 128, 128],
        ],
    ],
    [
        [
            [253, 9, 248, 251, 207, 208, 255, 192, 128, 128, 128],
            [175, 13, 224, 243, 193, 185, 249, 198, 255, 255, 128],
            [73, 17, 171, 221, 161, 179, 236, 167, 255, 234, 128],
        ],
        [
            [1, 95, 247, 253, 212, 183, 255, 255, 128, 128, 128],
            [239, 90, 244, 250, 211, 209, 255, 255, 128, 128, 128],
            [155, 77, 195, 248, 188, 195, 255, 255, 128, 128, 128],
        ],
        [
            [1, 24, 239, 251, 218, 219, 255, 205, 128, 128, 128],
            [201, 51, 219, 255, 196, 186, 128, 128, 128, 128, 128],
            [69, 46, 190, 239, 201, 218, 255, 228, 128, 128, 128],
        ],
        [
            [1, 191, 251, 255, 255, 128, 128, 128, 128, 128, 128],
            [223, 165, 249, 255, 213, 255, 128, 128, 128, 128, 128],
            [141, 124, 248, 255, 255, 128, 128, 128, 128, 128, 128],
        ],
        [
            [1, 16, 248, 255, 255, 128, 128, 128, 128, 128, 128],
            [190, 36, 230, 255, 236, 255, 128, 128, 128, 128, 128],
            [149, 1, 255, 128, 128, 128, 128, 128, 128, 128, 128],
        ],
        [
            [1, 226, 255, 128, 128, 128, 128, 128, 128, 128, 128],
            [247, 192, 255, 128, 128, 128, 128, 128, 128, 128, 128],
            [240, 128, 255, 128, 128, 128, 128, 128, 128, 128, 128],
        ],
        [
            [1, 134, 252, 255, 255, 128, 128, 128, 128, 128, 128],
            [213, 62, 250, 255, 255, 128, 128, 128, 128, 128, 128],
            [55, 93, 255, 128, 128, 128, 128, 128, 128, 128, 128],
        ],
        [
            [128, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128],
            [128, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128],
            [128, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128],
        ],
    ],
    [
        [
            [202, 24, 213, 235, 186, 191, 220, 160, 240, 175, 255],
            [126, 38, 182, 232, 169, 184, 228, 174, 255, 187, 128],
            [61, 46, 138, 219, 151, 178, 240, 170, 255, 216, 128],
        ],
        [
            [1, 112, 230, 250, 199, 191, 247, 159, 255, 255, 128],
            [166, 109, 228, 252, 211, 215, 255, 174, 128, 128, 128],
            [39, 77, 162, 232, 172, 180, 245, 178, 255, 255, 128],
        ],
        [
            [1, 52, 220, 246, 198, 199, 249, 220, 255, 255, 128],
            [124, 74, 191, 243, 183, 193, 250, 221, 255, 255, 128],
            [24, 71, 130, 219, 154, 170, 243, 182, 255, 255, 128],
        ],
        [
            [1, 182, 225, 249, 219, 240, 255, 224, 128, 128, 128],
            [149, 150, 226, 252, 216, 205, 255, 171, 128, 128, 128],
            [28, 108, 170, 242, 183, 194, 254, 223, 255, 255, 128],
        ],
        [
            [1, 81, 230, 252, 204, 203, 255, 192, 128, 128, 128],
            [123, 102, 209, 247, 188, 196, 255, 233, 128, 128, 128],
            [20, 95, 153, 243, 164, 173, 255, 203, 128, 128, 128],
        ],
        [
            [1, 222, 248, 255, 216, 213, 128, 128, 128, 128, 128],
            [168, 175, 246, 252, 235, 205, 255, 255, 128, 128, 128],
            [47, 116, 215, 255, 211, 212, 255, 255, 128, 128, 128],
        ],
        [
            [1, 121, 236, 253, 212, 214, 255, 255, 128, 128, 128],
            [141, 84, 213, 252, 201, 202, 255, 219, 128, 128, 128],
            [42, 80, 160, 240, 162, 185, 255, 205, 128, 128, 128],
        ],
        [
            [1, 1, 255, 128, 128, 128, 128, 128, 128, 128, 128],
            [244, 1, 255, 128, 128, 128, 128, 128, 128, 128, 128],
            [238, 1, 255, 128, 128, 128, 128, 128, 128, 128, 128],
        ],
    ],
];
static COEFF_UPDATE_PROBS: Probabilities = [
    [
        [
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [176, 246, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [223, 241, 252, 255, 255, 255, 255, 255, 255, 255, 255],
            [249, 253, 253, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 244, 252, 255, 255, 255, 255, 255, 255, 255, 255],
            [234, 254, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [253, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 246, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [239, 253, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [254, 255, 254, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 248, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [251, 255, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 253, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [251, 254, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [254, 255, 254, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 254, 253, 255, 254, 255, 255, 255, 255, 255, 255],
            [250, 255, 254, 255, 254, 255, 255, 255, 255, 255, 255],
            [254, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
    ],
    [
        [
            [217, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [225, 252, 241, 253, 255, 255, 254, 255, 255, 255, 255],
            [234, 250, 241, 250, 253, 255, 253, 254, 255, 255, 255],
        ],
        [
            [255, 254, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [223, 254, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [238, 253, 254, 254, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 248, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [249, 254, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 253, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [247, 254, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 253, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [252, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 254, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [253, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 254, 253, 255, 255, 255, 255, 255, 255, 255, 255],
            [250, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [254, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
    ],
    [
        [
            [186, 251, 250, 255, 255, 255, 255, 255, 255, 255, 255],
            [234, 251, 244, 254, 255, 255, 255, 255, 255, 255, 255],
            [251, 251, 243, 253, 254, 255, 254, 255, 255, 255, 255],
        ],
        [
            [255, 253, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [236, 253, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [251, 253, 253, 254, 254, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 254, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [254, 254, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 254, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [254, 254, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [254, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [254, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
    ],
    [
        [
            [248, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [250, 254, 252, 254, 255, 255, 255, 255, 255, 255, 255],
            [248, 254, 249, 253, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 253, 253, 255, 255, 255, 255, 255, 255, 255, 255],
            [246, 253, 253, 255, 255, 255, 255, 255, 255, 255, 255],
            [252, 254, 251, 254, 254, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 254, 252, 255, 255, 255, 255, 255, 255, 255, 255],
            [248, 254, 253, 255, 255, 255, 255, 255, 255, 255, 255],
            [253, 255, 254, 254, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 251, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [245, 251, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [253, 253, 254, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 251, 253, 255, 255, 255, 255, 255, 255, 255, 255],
            [252, 253, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 254, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 252, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [249, 255, 254, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 254, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 255, 253, 255, 255, 255, 255, 255, 255, 255, 255],
            [250, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
        [
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [254, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
            [255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
        ],
    ],
];
const DC_TABLE: [u8; 128] = [
    4, 5, 6, 7, 8, 9, 10, 10, 11, 12, 13, 14, 15, 16, 17, 17, 18, 19, 20, 20, 21, 21, 22, 22, 23,
    23, 24, 25, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 37, 38, 39, 40, 41, 42, 43, 44,
    45, 46, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67,
    68, 69, 70, 71, 72, 73, 74, 75, 76, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 91,
    93, 95, 96, 98, 100, 101, 102, 104, 106, 108, 110, 112, 114, 116, 118, 122, 124, 126, 128, 130,
    132, 134, 136, 138, 140, 143, 145, 148, 151, 154, 157,
];
const LUMA_ORIGIN: usize = LUMA_STRIDE + 8;
const LUMA_STRIDE: usize = 32;
const MODE_DC: u8 = 0;
const MODE_HD: u8 = 8;
const MODE_HE: u8 = 3;
const MODE_HU: u8 = 9;
const MODE_LD: u8 = 4;
const MODE_RD: u8 = 5;
const MODE_TM: u8 = 1;
const MODE_VE: u8 = 2;
const MODE_VL: u8 = 7;
const MODE_VR: u8 = 6;
const ZIGZAG: [u8; 16] = [0, 1, 4, 8, 5, 2, 3, 6, 9, 12, 13, 10, 7, 11, 14, 15];

struct BoolReader<'data> {
    bits: i32,
    data: &'data [u8],
    eof: bool,
    position: usize,
    range: u32,
    value: u64,
}

impl<'data> BoolReader<'data> {
    fn bit(&mut self, probability: u8) -> bool {
        if self.bits < 0_i32 {
            self.load();
        }
        let split = (self.range * u32::from(probability)) >> 8_u32;
        let bit = self.value >> self.bits > u64::from(split);
        let range = if bit {
            self.value -= u64::from(split + 1) << self.bits;
            self.range - split
        } else {
            split + 1
        };
        let shift = range.leading_zeros() - 24;
        self.bits -= i32::try_from(shift).unwrap_or_default();
        self.range = (range << shift) - 1;
        bit
    }

    fn flag(&mut self) -> bool {
        self.bit(128)
    }

    fn literal(&mut self, count: u32) -> i32 {
        let mut value = 0_i32;
        for _ in 0..count {
            value = (value << 1_u32) | i32::from(self.flag());
        }
        value
    }

    fn load(&mut self) {
        if let Some(chunk) = self
            .data
            .get(self.position..)
            .and_then(<[u8]>::first_chunk::<8>)
        {
            self.value = (self.value << 56_u32) | (u64::from_be_bytes(*chunk) >> 8_u32);
            self.position += 7;
            self.bits += 56_i32;
        } else if let Some(&byte) = self.data.get(self.position) {
            self.value = (self.value << 8_u32) | u64::from(byte);
            self.position += 1;
            self.bits += 8_i32;
        } else if self.eof {
            self.bits = 0_i32;
        } else {
            self.value <<= 8_u32;
            self.bits += 8_i32;
            self.eof = true;
        }
    }

    fn new(data: &'data [u8]) -> Self {
        let mut reader = Self {
            bits: -8,
            data,
            eof: false,
            position: 0,
            range: 254,
            value: 0,
        };
        reader.load();
        reader
    }

    fn probability(&mut self) -> u8 {
        let mut value = 0_u8;
        for _ in 0_i32..8_i32 {
            value = (value << 1_u32) | u8::from(self.flag());
        }
        value
    }

    fn signed(&mut self, magnitude: i32) -> i32 {
        if self.bits < 0_i32 {
            self.load();
        }
        let position = self.bits;
        let split = self.range >> 1_u32;

        self.bits -= 1_i32;
        if self.value >> position > u64::from(split) {
            self.range = (self.range - 1) | 1;
            self.value -= u64::from(split + 1) << position;
            -magnitude
        } else {
            self.range |= 1;
            magnitude
        }
    }

    fn signed_literal(&mut self, count: u32) -> i32 {
        let value = self.literal(count);
        if self.flag() { -value } else { value }
    }

    fn tree(&mut self, tree: &[i8], probabilities: &[u8]) -> u8 {
        let mut index = 0_usize;
        loop {
            let node = tree[index + usize::from(self.bit(probabilities[index >> 1_u32]))];
            if node <= 0 {
                return node.unsigned_abs();
            }
            index = usize::from(node.unsigned_abs());
        }
    }
}

#[derive(Clone, Copy)]
enum Filter {
    Complex,
    Simple,
}

struct Frame<'data> {
    filter: Option<Filter>,
    first: BoolReader<'data>,
    partitions: Vec<BoolReader<'data>>,
    probabilities: Probabilities,
    quant: [Quant; 4],
    segment_map: Option<[u8; 3]>,
    skip_probability: Option<u8>,
    strengths: [[Strength; 2]; 4],
}

struct Macroblock {
    chroma_mode: u8,
    coefficients: [i16; 384],
    flags: [u8; 24],
    intra4: bool,
    luma_mode: u8,
    modes: [u8; 16],
    segment: usize,
    skip: bool,
}

struct Planes {
    chroma_stride: usize,
    luma_stride: usize,
    top_u: Vec<u8>,
    top_v: Vec<u8>,
    top_y: Vec<u8>,
    u_plane: Vec<u8>,
    v_plane: Vec<u8>,
    y_plane: Vec<u8>,
}

type Probabilities = [[[[u8; 11]; 3]; 8]; 4];

#[derive(Clone, Copy)]
struct Quant {
    uv: [i32; 2],
    y1: [i32; 2],
    y2: [i32; 2],
}

struct Segments {
    absolute: bool,
    enabled: bool,
    levels: [i32; 4],
    map: Option<[u8; 3]>,
    quantizers: [i32; 4],
}

impl Segments {
    const fn value(&self, values: [i32; 4], segment: usize, base: i32) -> i32 {
        if !self.enabled {
            base
        } else if self.absolute {
            values[segment]
        } else {
            values[segment] + base
        }
    }
}

#[derive(Clone, Copy)]
struct Strength {
    hev: i32,
    inner: bool,
    interior: i32,
    limit: i32,
}

#[derive(Clone, Copy)]
enum Taps {
    Four,
    Six,
}

fn add_residual(coefficients: &[i16], flag: u8, buffer: &mut [u8], at: usize, stride: usize) {
    match flag {
        0 => {}
        1 => {
            let dc = (i32::from(coefficients[0]) + 4_i32) >> 3_u32;
            for row in 0..4 {
                for pixel in &mut buffer[at + row * stride..][..4] {
                    *pixel = narrow(i32::from(*pixel) + dc);
                }
            }
        }
        _ => transform(coefficients, buffer, at, stride),
    }
}

const fn average2(a: u32, b: u32) -> u32 {
    (a + b + 1) >> 1_u32
}

const fn average3(a: u32, b: u32, c: u32) -> u32 {
    (a + 2 * b + c + 2) >> 2_u32
}

fn clip_index(value: i32, max: i32) -> usize {
    usize::try_from(value.clamp(0, max)).unwrap_or_default()
}

fn coefficient_probabilities(first: &mut BoolReader<'_>) -> Probabilities {
    let mut probabilities = COEFF_PROBS;
    for (bands, updates) in probabilities.iter_mut().zip(&COEFF_UPDATE_PROBS) {
        for (contexts, context_updates) in bands.iter_mut().zip(updates) {
            for (nodes, node_updates) in contexts.iter_mut().zip(context_updates) {
                for (probability, &update) in nodes.iter_mut().zip(node_updates) {
                    if first.bit(update) {
                        *probability = first.probability();
                    }
                }
            }
        }
    }
    probabilities
}

fn complex_edge(
    plane: &mut [u8],
    at: usize,
    step: usize,
    along: usize,
    count: usize,
    limits: [i32; 3],
    taps: Taps,
) {
    let [threshold, interior, hev] = limits;
    let limit = 2_i32 * threshold + 1_i32;
    for index in 0..count {
        let pos = at + index * along;
        let sample = |offset: usize| i32::from(plane[offset]);
        let [p3, p2, p1, p0] = [
            sample(pos - 4 * step),
            sample(pos - 3 * step),
            sample(pos - 2 * step),
            sample(pos - step),
        ];
        let [q0, q1, q2, q3] = [
            sample(pos),
            sample(pos + step),
            sample(pos + 2 * step),
            sample(pos + 3 * step),
        ];
        if 4_i32 * (p0 - q0).abs() + (p1 - q1).abs() > limit
            || (p3 - p2).abs() > interior
            || (p2 - p1).abs() > interior
            || (p1 - p0).abs() > interior
            || (q3 - q2).abs() > interior
            || (q2 - q1).abs() > interior
            || (q1 - q0).abs() > interior
        {
            continue;
        }
        if (p1 - p0).abs() > hev || (q1 - q0).abs() > hev {
            taps2(plane, pos, step);
            continue;
        }
        match taps {
            Taps::Four => {
                let a = 3_i32 * (q0 - p0);
                let a1 = ((a + 4_i32) >> 3_u32).clamp(-16_i32, 15_i32);
                let a2 = ((a + 3_i32) >> 3_u32).clamp(-16_i32, 15_i32);
                let a3 = (a1 + 1_i32) >> 1_u32;
                plane[pos - 2 * step] = narrow(p1 + a3);
                plane[pos - step] = narrow(p0 + a2);
                plane[pos] = narrow(q0 - a1);
                plane[pos + step] = narrow(q1 - a3);
            }
            Taps::Six => {
                let a = (3_i32 * (q0 - p0) + (p1 - q1).clamp(-128_i32, 127_i32))
                    .clamp(-128_i32, 127_i32);
                let a1 = (27_i32 * a + 63_i32) >> 7_u32;
                let a2 = (18_i32 * a + 63_i32) >> 7_u32;
                let a3 = (9_i32 * a + 63_i32) >> 7_u32;
                plane[pos - 3 * step] = narrow(p2 + a3);
                plane[pos - 2 * step] = narrow(p1 + a2);
                plane[pos - step] = narrow(p0 + a1);
                plane[pos] = narrow(q0 - a1);
                plane[pos + step] = narrow(q1 - a2);
                plane[pos + 2 * step] = narrow(q2 - a3);
            }
        }
    }
}

fn convert(planes: &Planes, width: usize, height: usize, channels: usize) -> Vec<u8> {
    let mut samples = vec![255_u8; width * height * channels];
    let chroma_width = width.div_ceil(2);
    let chroma_rows = height.div_ceil(2);
    for (row, line) in samples.chunks_exact_mut(width * channels).enumerate() {
        let near = row >> 1_u32;
        let far = if row == 0 {
            0
        } else if row & 1 == 1 {
            ((row + 1) >> 1_u32).min(chroma_rows - 1)
        } else {
            near - 1
        };
        let stride = planes.chroma_stride;
        upsample_row(
            &planes.y_plane[row * planes.luma_stride..][..width],
            [
                &planes.u_plane[near * stride..][..chroma_width],
                &planes.v_plane[near * stride..][..chroma_width],
                &planes.u_plane[far * stride..][..chroma_width],
                &planes.v_plane[far * stride..][..chroma_width],
            ],
            line,
            channels,
        );
    }
    samples
}

pub(crate) fn decode(data: &[u8], channels: usize) -> Outcome<Vec<u8>> {
    let [width, height] = dimensions(data)?.map(|side| usize::try_from(side).unwrap_or_default());
    let Frame {
        filter,
        mut first,
        mut partitions,
        probabilities,
        quant,
        segment_map,
        skip_probability,
        strengths,
    } = frame(data)?;
    let mb_width = width.div_ceil(16);
    let mb_height = height.div_ceil(16);
    let luma_stride = mb_width * 16;
    let chroma_stride = mb_width * 8;
    let mut planes = Planes {
        chroma_stride,
        luma_stride,
        top_u: vec![0; chroma_stride],
        top_v: vec![0; chroma_stride],
        top_y: vec![0; luma_stride],
        u_plane: vec![0; chroma_stride * mb_height * 8],
        v_plane: vec![0; chroma_stride * mb_height * 8],
        y_plane: vec![0; luma_stride * mb_height * 16],
    };
    let mut intra_top = vec![[MODE_DC; 4]; mb_width];
    let mut nonzero_top = vec![[0_u8; 9]; mb_width];
    let mut row_strengths = vec![strengths[0][0]; mb_width];
    let mut block = Macroblock {
        chroma_mode: MODE_DC,
        coefficients: [0; 384],
        flags: [0; 24],
        intra4: false,
        luma_mode: MODE_DC,
        modes: [MODE_DC; 16],
        segment: 0,
        skip: false,
    };
    let partition_mask = partitions.len() - 1;
    for mb_y in 0..mb_height {
        let mut intra_left = [MODE_DC; 4];
        let mut nonzero_left = [0_u8; 9];
        let tokens = &mut partitions[mb_y & partition_mask];
        for mb_x in 0..mb_width {
            parse_modes(
                &mut first,
                segment_map,
                skip_probability,
                &mut intra_top[mb_x],
                &mut intra_left,
                &mut block,
            );
            let nonzero = parse_residuals(
                tokens,
                &probabilities,
                quant[block.segment],
                &mut block,
                [&mut nonzero_top[mb_x], &mut nonzero_left],
            );
            if tokens.eof {
                return Err(Failure::request("Truncated VP8 token partition"));
            }
            let mut strength = strengths[block.segment][usize::from(block.intra4)];
            strength.inner |= nonzero;
            row_strengths[mb_x] = strength;
            reconstruct(&block, &mut planes, mb_x, mb_y);
        }
        if first.eof {
            return Err(Failure::request("Truncated VP8 mode partition"));
        }
        let bottom = (mb_y * 16 + 15) * luma_stride;
        planes
            .top_y
            .copy_from_slice(&planes.y_plane[bottom..bottom + luma_stride]);
        let chroma_bottom = (mb_y * 8 + 7) * chroma_stride;
        planes
            .top_u
            .copy_from_slice(&planes.u_plane[chroma_bottom..chroma_bottom + chroma_stride]);
        planes
            .top_v
            .copy_from_slice(&planes.v_plane[chroma_bottom..chroma_bottom + chroma_stride]);
        if let Some(kind) = filter {
            filter_row(&mut planes, &row_strengths, kind, mb_y);
        }
    }
    Ok(convert(&planes, width, height, channels))
}

pub(crate) fn dimensions(data: &[u8]) -> Outcome<[u32; 2]> {
    let header = data
        .first_chunk::<10>()
        .ok_or_else(|| Failure::request("Truncated VP8 frame header"))?;
    let [
        tag0,
        tag1,
        tag2,
        start0,
        start1,
        start2,
        width0,
        width1,
        height0,
        height1,
    ] = *header;
    let tag = u32::from(tag0) | (u32::from(tag1) << 8_u32) | (u32::from(tag2) << 16_u32);
    if tag & 1 != 0 {
        return Err(Failure::request("VP8 frame is not a key frame"));
    }
    if (tag >> 1_u32) & 7 > 3 || (tag >> 4_u32) & 1 == 0 {
        return Err(Failure::request("Invalid VP8 key frame parameters"));
    }
    if usize::try_from(tag >> 5_u32).map_or(true, |length| length >= data.len()) {
        return Err(Failure::request("Invalid VP8 partition length"));
    }
    if [start0, start1, start2] != [0x9D, 0x01, 0x2A] {
        return Err(Failure::request("Missing VP8 start code"));
    }
    let width = u32::from(u16::from_le_bytes([width0, width1]) & 0x3FFF);
    let height = u32::from(u16::from_le_bytes([height0, height1]) & 0x3FFF);
    if width == 0 || height == 0 {
        return Err(Failure::request("VP8 frame has an empty size"));
    }
    Ok([width, height])
}

fn filter_macroblock(
    plane: &mut [u8],
    at: usize,
    stride: usize,
    offsets: &[usize],
    kind: Filter,
    strength: Strength,
    position: [usize; 2],
) {
    let edge = [strength.limit + 4_i32, strength.interior, strength.hev];
    let inner = [strength.limit, strength.interior, strength.hev];
    let count = if offsets.len() == 3 { 16 } else { 8 };
    let run = |target: &mut [u8], start: usize, step: usize, limits: [i32; 3], taps: Taps| {
        let along = if step == 1 { stride } else { 1 };
        match kind {
            Filter::Simple => simple_edge(target, start, step, along, limits[0]),
            Filter::Complex => complex_edge(target, start, step, along, count, limits, taps),
        }
    };
    if position[0] > 0 {
        run(plane, at, 1, edge, Taps::Six);
    }
    if strength.inner {
        for &offset in offsets {
            run(plane, at + offset, 1, inner, Taps::Four);
        }
    }
    if position[1] > 0 {
        run(plane, at, stride, edge, Taps::Six);
    }
    if strength.inner {
        for &offset in offsets {
            run(plane, at + offset * stride, stride, inner, Taps::Four);
        }
    }
}

fn filter_row(planes: &mut Planes, strengths: &[Strength], kind: Filter, mb_y: usize) {
    let luma_stride = planes.luma_stride;
    let chroma_stride = planes.chroma_stride;
    let planes_used = match kind {
        Filter::Complex => 3,
        Filter::Simple => 1,
    };
    for (mb_x, &strength) in strengths.iter().enumerate() {
        if strength.limit == 0_i32 {
            continue;
        }
        let luma = mb_y * 16 * luma_stride + mb_x * 16;
        let chroma = mb_y * 8 * chroma_stride + mb_x * 8;
        let targets: [(&mut [u8], usize, usize, &[usize]); 3] = [
            (&mut planes.y_plane, luma, luma_stride, &[4, 8, 12]),
            (&mut planes.u_plane, chroma, chroma_stride, &[4]),
            (&mut planes.v_plane, chroma, chroma_stride, &[4]),
        ];
        for (plane, at, stride, offsets) in targets.into_iter().take(planes_used) {
            filter_macroblock(plane, at, stride, offsets, kind, strength, [mb_x, mb_y]);
        }
    }
}

fn frame(data: &[u8]) -> Outcome<Frame<'_>> {
    let tag = data
        .first_chunk::<3>()
        .map(|bytes| {
            u32::from(bytes[0]) | (u32::from(bytes[1]) << 8_u32) | (u32::from(bytes[2]) << 16_u32)
        })
        .ok_or_else(|| Failure::request("Truncated VP8 frame header"))?;
    let (first_data, tokens) = data
        .get(10..)
        .and_then(|rest| rest.split_at_checked(usize::try_from(tag >> 5_u32).ok()?))
        .ok_or_else(|| Failure::request("Invalid VP8 partition length"))?;
    let mut first = BoolReader::new(first_data);
    let _: i32 = first.literal(2);
    let segments = segment_header(&mut first);
    let simple = first.flag();
    let level = first.literal(6);
    let sharpness = first.literal(3);
    let mut deltas = [0_i32; 2];
    if first.flag() && first.flag() {
        for delta in &mut deltas {
            for slot in 0_i32..4_i32 {
                if first.flag() {
                    let value = first.signed_literal(6);
                    if slot == 0_i32 {
                        *delta = value;
                    }
                }
            }
        }
    }
    let partitions = split_partitions(&mut first, tokens)?;
    let base = first.literal(7);
    let mut offsets = [0_i32; 5];
    for offset in &mut offsets {
        if first.flag() {
            *offset = first.signed_literal(4);
        }
    }
    let quant = array::from_fn(|segment| {
        quantizer(segments.value(segments.quantizers, segment, base), offsets)
    });
    let _: bool = first.flag();
    let probabilities = coefficient_probabilities(&mut first);
    let skip_probability = first.flag().then(|| first.probability());
    if first.eof {
        return Err(Failure::request("Truncated VP8 frame header"));
    }
    let strengths = array::from_fn(|segment| {
        let segment_level = segments.value(segments.levels, segment, level);
        [
            strength(segment_level + deltas[0], sharpness),
            Strength {
                inner: true,
                ..strength(segment_level + deltas[0] + deltas[1], sharpness)
            },
        ]
    });
    Ok(Frame {
        filter: if level == 0 {
            None
        } else if simple {
            Some(Filter::Simple)
        } else {
            Some(Filter::Complex)
        },
        first,
        partitions,
        probabilities,
        quant,
        segment_map: segments.map,
        skip_probability,
        strengths,
    })
}

fn large_value(reader: &mut BoolReader<'_>, probabilities: [u8; 11]) -> i32 {
    if !reader.bit(probabilities[3]) {
        if reader.bit(probabilities[4]) {
            3 + i32::from(reader.bit(probabilities[5]))
        } else {
            2
        }
    } else if !reader.bit(probabilities[6]) {
        if reader.bit(probabilities[7]) {
            let high = 2 * i32::from(reader.bit(165));
            7 + high + i32::from(reader.bit(145))
        } else {
            5 + i32::from(reader.bit(159))
        }
    } else {
        let high = usize::from(reader.bit(probabilities[8]));
        let low = usize::from(reader.bit(probabilities[9 + high]));
        let category = 2 * high + low;
        let table: &[u8] = match category {
            0 => &CATEGORY_3,
            1 => &CATEGORY_4,
            2 => &CATEGORY_5,
            _ => &CATEGORY_6,
        };
        let mut value = 0_i32;
        for &probability in table {
            value = 2 * value + i32::from(reader.bit(probability));
        }
        value + 3 + (8 << category)
    }
}

fn load_edges(
    planes: &Planes,
    luma: &mut [u8; LUMA_STRIDE * 17],
    chroma: &mut [[u8; CHROMA_STRIDE * 9]; 2],
    mb_x: usize,
    mb_y: usize,
) {
    let top = LUMA_ORIGIN - LUMA_STRIDE;
    let chroma_top = CHROMA_ORIGIN - CHROMA_STRIDE;
    if mb_y == 0 {
        luma[top - 1..top + 20].fill(127);
        for buffer in chroma.iter_mut() {
            buffer[chroma_top - 1..chroma_top + 8].fill(127);
        }
    } else {
        let x0 = mb_x * 16;
        luma[top - 1] = if mb_x == 0 { 129 } else { planes.top_y[x0 - 1] };
        luma[top..top + 16].copy_from_slice(&planes.top_y[x0..x0 + 16]);
        if x0 + 16 < planes.luma_stride {
            luma[top + 16..top + 20].copy_from_slice(&planes.top_y[x0 + 16..x0 + 20]);
        } else {
            luma[top + 16..top + 20].fill(planes.top_y[x0 + 15]);
        }
        let c0 = mb_x * 8;
        for (buffer, saved) in chroma.iter_mut().zip([&planes.top_u, &planes.top_v]) {
            buffer[chroma_top - 1] = if mb_x == 0 { 129 } else { saved[c0 - 1] };
            buffer[chroma_top..chroma_top + 8].copy_from_slice(&saved[c0..c0 + 8]);
        }
    }
    for row in [3, 7, 11] {
        luma.copy_within(top + 16..top + 20, LUMA_ORIGIN + row * LUMA_STRIDE + 16);
    }
    let luma_row = mb_y * 16 * planes.luma_stride + mb_x * 16;
    for row in 0..16 {
        luma[LUMA_ORIGIN + row * LUMA_STRIDE - 1] = if mb_x == 0 {
            129
        } else {
            planes.y_plane[luma_row + row * planes.luma_stride - 1]
        };
    }
    let chroma_row = mb_y * 8 * planes.chroma_stride + mb_x * 8;
    for (buffer, plane) in chroma.iter_mut().zip([&planes.u_plane, &planes.v_plane]) {
        for row in 0..8 {
            buffer[CHROMA_ORIGIN + row * CHROMA_STRIDE - 1] = if mb_x == 0 {
                129
            } else {
                plane[chroma_row + row * planes.chroma_stride - 1]
            };
        }
    }
}

fn narrow(value: i32) -> u8 {
    value.clamp(0, 255).to_le_bytes()[0]
}

fn parse_modes(
    reader: &mut BoolReader<'_>,
    segment_map: Option<[u8; 3]>,
    skip: Option<u8>,
    top: &mut [u8; 4],
    left: &mut [u8; 4],
    block: &mut Macroblock,
) {
    block.segment = segment_map.map_or(0, |probabilities| {
        if reader.bit(probabilities[0]) {
            2 + usize::from(reader.bit(probabilities[2]))
        } else {
            usize::from(reader.bit(probabilities[1]))
        }
    });
    block.skip = skip.is_some_and(|probability| reader.bit(probability));
    block.intra4 = !reader.bit(145);
    if block.intra4 {
        for (row, mode_row) in block.modes.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let mut mode = left[row];
            for (column, slot) in mode_row.iter_mut().enumerate() {
                mode = reader.tree(
                    &BMODE_TREE,
                    &BMODE_PROBS[usize::from(top[column])][usize::from(mode)],
                );
                top[column] = mode;
                *slot = mode;
            }
            left[row] = mode;
        }
    } else {
        let mode = if reader.bit(156) {
            if reader.bit(128) { MODE_TM } else { MODE_HE }
        } else if reader.bit(163) {
            MODE_VE
        } else {
            MODE_DC
        };
        block.luma_mode = mode;
        *top = [mode; 4];
        *left = [mode; 4];
    }
    block.chroma_mode = if !reader.bit(142) {
        MODE_DC
    } else if !reader.bit(114) {
        MODE_VE
    } else if reader.bit(183) {
        MODE_TM
    } else {
        MODE_HE
    };
}

fn parse_residuals(
    reader: &mut BoolReader<'_>,
    probabilities: &Probabilities,
    quant: Quant,
    block: &mut Macroblock,
    contexts: [&mut [u8; 9]; 2],
) -> bool {
    let [top, left] = contexts;
    block.coefficients = [0; 384];
    block.flags = [0; 24];
    if block.skip {
        top[..8].fill(0);
        left[..8].fill(0);
        if !block.intra4 {
            top[8] = 0;
            left[8] = 0;
        }
        return false;
    }
    let first = if block.intra4 {
        0
    } else {
        let mut dc = [0_i16; 16];
        let context = usize::from(top[8] + left[8]);
        let count = read_coefficients(reader, &probabilities[1], context, quant.y2, 0, &mut dc);
        let nonzero = u8::from(count > 0);
        top[8] = nonzero;
        left[8] = nonzero;
        if count > 1 {
            walsh(&dc, &mut block.coefficients);
        } else {
            let value = wrap16((i32::from(dc[0]) + 3) >> 3_u32);
            for coefficient in block.coefficients[..256].iter_mut().step_by(16) {
                *coefficient = value;
            }
        }
        1
    };
    let luma_probabilities = &probabilities[if block.intra4 { 3 } else { 0 }];
    let mut any = false;
    for index in 0..16 {
        let (row, column) = (index >> 2_u32, index & 3);
        let context = usize::from(top[column] + left[row]);
        let output = &mut block.coefficients[index * 16..][..16];
        let count = read_coefficients(reader, luma_probabilities, context, quant.y1, first, output);
        let nonzero = u8::from(count > first);
        top[column] = nonzero;
        left[row] = nonzero;
        block.flags[index] = if count > 1 {
            2
        } else {
            u8::from(output[0] != 0)
        };
        any |= block.flags[index] != 0;
    }
    for index in 16..24 {
        let local = index & 3;
        let base = if index < 20 { 4 } else { 6 };
        let (row, column) = (base + (local >> 1_u32), base + (local & 1));
        let context = usize::from(top[column] + left[row]);
        let output = &mut block.coefficients[index * 16..][..16];
        let count = read_coefficients(reader, &probabilities[2], context, quant.uv, 0, output);
        let nonzero = u8::from(count > 0);
        top[column] = nonzero;
        left[row] = nonzero;
        block.flags[index] = if count > 1 {
            2
        } else {
            u8::from(output[0] != 0)
        };
        any |= block.flags[index] != 0;
    }
    any
}

fn split_partitions<'data>(
    first: &mut BoolReader<'data>,
    tokens: &'data [u8],
) -> Outcome<Vec<BoolReader<'data>>> {
    let count = 1_usize << first.literal(2);
    let (sizes, mut remaining) = tokens
        .split_at_checked(3 * (count - 1))
        .ok_or_else(|| Failure::request("Truncated VP8 partition table"))?;
    let mut partitions = Vec::with_capacity(count);
    for size in sizes.as_chunks::<3>().0 {
        let length = (usize::from(size[0])
            | (usize::from(size[1]) << 8_u32)
            | (usize::from(size[2]) << 16_u32))
            .min(remaining.len());
        let (partition, rest) = remaining.split_at(length);
        partitions.push(BoolReader::new(partition));
        remaining = rest;
    }
    if remaining.is_empty() {
        return Err(Failure::request("Truncated VP8 token partition"));
    }
    partitions.push(BoolReader::new(remaining));
    Ok(partitions)
}

fn predict4(buffer: &mut [u8], at: usize, mode: u8) {
    let above = at - LUMA_STRIDE;
    let [ta, tb, tc, td, te, tf, tg, th]: [u32; 8] =
        array::from_fn(|index| u32::from(buffer[above + index]));
    let [li, lj, lk, ll]: [u32; 4] =
        array::from_fn(|index| u32::from(buffer[at + index * LUMA_STRIDE - 1]));
    let corner = u32::from(buffer[above - 1]);
    let rows: [[u32; 4]; 4] = match mode {
        MODE_TM => array::from_fn(|row| {
            let left = i32::try_from([li, lj, lk, ll][row]).unwrap_or_default();
            let offset = left - i32::try_from(corner).unwrap_or_default();
            [ta, tb, tc, td]
                .map(|top| u32::from(narrow(i32::try_from(top).unwrap_or_default() + offset)))
        }),
        MODE_VE => {
            [[
                average3(corner, ta, tb),
                average3(ta, tb, tc),
                average3(tb, tc, td),
                average3(tc, td, te),
            ]; 4]
        }
        MODE_HE => [
            [average3(corner, li, lj); 4],
            [average3(li, lj, lk); 4],
            [average3(lj, lk, ll); 4],
            [average3(lk, ll, ll); 4],
        ],
        MODE_LD => {
            let diagonal = [
                average3(ta, tb, tc),
                average3(tb, tc, td),
                average3(tc, td, te),
                average3(td, te, tf),
                average3(te, tf, tg),
                average3(tf, tg, th),
                average3(tg, th, th),
            ];
            array::from_fn(|row| array::from_fn(|column| diagonal[row + column]))
        }
        MODE_RD => {
            let diagonal = [
                average3(lj, lk, ll),
                average3(li, lj, lk),
                average3(corner, li, lj),
                average3(ta, corner, li),
                average3(tb, ta, corner),
                average3(tc, tb, ta),
                average3(td, tc, tb),
            ];
            array::from_fn(|row| array::from_fn(|column| diagonal[3 + column - row]))
        }
        MODE_VR => {
            let [xa, ab, bc, cd] = [
                average2(corner, ta),
                average2(ta, tb),
                average2(tb, tc),
                average2(tc, td),
            ];
            let ixa = average3(li, corner, ta);
            let xab = average3(corner, ta, tb);
            let abc = average3(ta, tb, tc);
            [
                [xa, ab, bc, cd],
                [ixa, xab, abc, average3(tb, tc, td)],
                [average3(lj, li, corner), xa, ab, bc],
                [average3(lk, lj, li), ixa, xab, abc],
            ]
        }
        MODE_VL => {
            let [ab, bc, cd, de] = [
                average2(ta, tb),
                average2(tb, tc),
                average2(tc, td),
                average2(td, te),
            ];
            let bcd = average3(tb, tc, td);
            let cde = average3(tc, td, te);
            let def = average3(td, te, tf);
            [
                [ab, bc, cd, de],
                [average3(ta, tb, tc), bcd, cde, def],
                [bc, cd, de, average3(te, tf, tg)],
                [bcd, cde, def, average3(tf, tg, th)],
            ]
        }
        MODE_HD => {
            let [ix, ji, kj] = [average2(li, corner), average2(lj, li), average2(lk, lj)];
            let ixa = average3(li, corner, ta);
            let jix = average3(lj, li, corner);
            let kji = average3(lk, lj, li);
            [
                [ix, ixa, average3(corner, ta, tb), average3(ta, tb, tc)],
                [ji, jix, ix, ixa],
                [kj, kji, ji, jix],
                [average2(ll, lk), average3(ll, lk, lj), kj, kji],
            ]
        }
        MODE_HU => {
            let [ij, jk, kl] = [average2(li, lj), average2(lj, lk), average2(lk, ll)];
            let jkl = average3(lj, lk, ll);
            let kll = average3(lk, ll, ll);
            [
                [ij, average3(li, lj, lk), jk, jkl],
                [jk, jkl, kl, kll],
                [kl, kll, ll, ll],
                [ll; 4],
            ]
        }
        _ => [[(ta + tb + tc + td + li + lj + lk + ll + 4) >> 3_u32; 4]; 4],
    };
    for (row, values) in rows.iter().enumerate() {
        for (pixel, &value) in buffer[at + row * LUMA_STRIDE..][..4].iter_mut().zip(values) {
            *pixel = value.to_le_bytes()[0];
        }
    }
}

fn predict_block(buffer: &mut [u8], at: usize, stride: usize, mode: u8, position: [usize; 2]) {
    let size = if stride == LUMA_STRIDE { 16 } else { 8 };
    let shift = if size == 16 { 4_i32 } else { 3_i32 };
    let above = at - stride;
    match mode {
        MODE_VE => {
            for row in 0..size {
                buffer.copy_within(above..above + size, at + row * stride);
            }
        }
        MODE_HE => {
            for row in 0..size {
                let line = at + row * stride;
                let left = buffer[line - 1];
                buffer[line..line + size].fill(left);
            }
        }
        MODE_TM => {
            let corner = i32::from(buffer[above - 1]);
            for row in 0..size {
                let line = at + row * stride;
                let offset = i32::from(buffer[line - 1]) - corner;
                for column in 0..size {
                    buffer[line + column] = narrow(i32::from(buffer[above + column]) + offset);
                }
            }
        }
        _ => {
            let top: u32 = buffer[above..above + size]
                .iter()
                .copied()
                .map(u32::from)
                .sum();
            let left: u32 = (0..size)
                .map(|row| u32::from(buffer[at + row * stride - 1]))
                .sum();
            let half = u32::try_from(size >> 1_u32).unwrap_or_default();
            let full = u32::try_from(size).unwrap_or_default();
            let value = match position {
                [0, 0] => 128,
                [0, _] => (top + half) >> shift,
                [_, 0] => (left + half) >> shift,
                _ => (top + left + full) >> (shift + 1_i32),
            };
            for row in 0..size {
                let line = at + row * stride;
                buffer[line..line + size].fill(value.to_le_bytes()[0]);
            }
        }
    }
}

fn quantizer(index: i32, offsets: [i32; 5]) -> Quant {
    let [
        luma_dc,
        second_direct,
        second_alternating,
        chroma_direct,
        chroma_alternating,
    ] = offsets;
    Quant {
        uv: [
            i32::from(DC_TABLE[clip_index(index + chroma_direct, 117)]),
            i32::from(AC_TABLE[clip_index(index + chroma_alternating, 127)]),
        ],
        y1: [
            i32::from(DC_TABLE[clip_index(index + luma_dc, 127)]),
            i32::from(AC_TABLE[clip_index(index, 127)]),
        ],
        y2: [
            i32::from(DC_TABLE[clip_index(index + second_direct, 127)]) * 2,
            ((i32::from(AC_TABLE[clip_index(index + second_alternating, 127)]) * 101_581)
                >> 16_u32)
                .max(8),
        ],
    }
}

fn read_coefficients(
    reader: &mut BoolReader<'_>,
    bands: &[[[u8; 11]; 3]; 8],
    context: usize,
    quant: [i32; 2],
    first: usize,
    output: &mut [i16],
) -> usize {
    let mut index = first;
    let mut probabilities = &bands[usize::from(BANDS[index])][context];
    while index < 16 {
        if !reader.bit(probabilities[0]) {
            return index;
        }
        while !reader.bit(probabilities[1]) {
            index += 1;
            if index == 16 {
                return 16;
            }
            probabilities = &bands[usize::from(BANDS[index])][0];
        }
        let (magnitude, next) = if reader.bit(probabilities[2]) {
            (large_value(reader, *probabilities), 2)
        } else {
            (1_i32, 1)
        };
        let factor = if index > 0 { quant[1] } else { quant[0] };
        output[usize::from(ZIGZAG[index])] = wrap16(reader.signed(magnitude) * factor);
        index += 1;
        probabilities = &bands[usize::from(BANDS[index])][next];
    }
    16
}

fn reconstruct(block: &Macroblock, planes: &mut Planes, mb_x: usize, mb_y: usize) {
    let mut luma = [0_u8; LUMA_STRIDE * 17];
    let mut chroma = [[0_u8; CHROMA_STRIDE * 9]; 2];
    load_edges(planes, &mut luma, &mut chroma, mb_x, mb_y);
    let blocks = block
        .coefficients
        .as_chunks::<16>()
        .0
        .iter()
        .zip(block.flags);
    if block.intra4 {
        for (index, ((coefficients, flag), &mode)) in blocks.clone().zip(&block.modes).enumerate() {
            let at = LUMA_ORIGIN + (index >> 2_u32) * 4 * LUMA_STRIDE + (index & 3) * 4;
            predict4(&mut luma, at, mode);
            add_residual(coefficients, flag, &mut luma, at, LUMA_STRIDE);
        }
    } else {
        predict_block(
            &mut luma,
            LUMA_ORIGIN,
            LUMA_STRIDE,
            block.luma_mode,
            [mb_x, mb_y],
        );
        for (index, (coefficients, flag)) in blocks.clone().take(16).enumerate() {
            let at = LUMA_ORIGIN + (index >> 2_u32) * 4 * LUMA_STRIDE + (index & 3) * 4;
            add_residual(coefficients, flag, &mut luma, at, LUMA_STRIDE);
        }
    }
    for (plane, buffer) in chroma.iter_mut().enumerate() {
        predict_block(
            buffer,
            CHROMA_ORIGIN,
            CHROMA_STRIDE,
            block.chroma_mode,
            [mb_x, mb_y],
        );
        for (index, (coefficients, flag)) in blocks.clone().skip(16 + 4 * plane).take(4).enumerate()
        {
            let at = CHROMA_ORIGIN + (index >> 1_u32) * 4 * CHROMA_STRIDE + (index & 1) * 4;
            add_residual(coefficients, flag, buffer, at, CHROMA_STRIDE);
        }
    }
    let luma_row = mb_y * 16 * planes.luma_stride + mb_x * 16;
    for row in 0..16 {
        planes.y_plane[luma_row + row * planes.luma_stride..][..16]
            .copy_from_slice(&luma[LUMA_ORIGIN + row * LUMA_STRIDE..][..16]);
    }
    let chroma_row = mb_y * 8 * planes.chroma_stride + mb_x * 8;
    for (plane, buffer) in [&mut planes.u_plane, &mut planes.v_plane]
        .into_iter()
        .zip(&chroma)
    {
        for row in 0..8 {
            plane[chroma_row + row * planes.chroma_stride..][..8]
                .copy_from_slice(&buffer[CHROMA_ORIGIN + row * CHROMA_STRIDE..][..8]);
        }
    }
}

fn segment_header(first: &mut BoolReader<'_>) -> Segments {
    let mut segments = Segments {
        absolute: false,
        enabled: first.flag(),
        levels: [0_i32; 4],
        map: None,
        quantizers: [0_i32; 4],
    };
    if !segments.enabled {
        return segments;
    }
    let update_map = first.flag();
    if first.flag() {
        segments.absolute = first.flag();
        for quantizer in &mut segments.quantizers {
            *quantizer = if first.flag() {
                first.signed_literal(7)
            } else {
                0_i32
            };
        }
        for level in &mut segments.levels {
            *level = if first.flag() {
                first.signed_literal(6)
            } else {
                0_i32
            };
        }
    }
    if update_map {
        let mut probabilities = [255_u8; 3];
        for probability in &mut probabilities {
            if first.flag() {
                *probability = first.probability();
            }
        }
        segments.map = Some(probabilities);
    }
    segments
}

fn simple_edge(plane: &mut [u8], at: usize, step: usize, along: usize, threshold: i32) {
    let limit = 2_i32 * threshold + 1_i32;
    for index in 0..16 {
        let pos = at + index * along;
        let p1 = i32::from(plane[pos - 2 * step]);
        let p0 = i32::from(plane[pos - step]);
        let q0 = i32::from(plane[pos]);
        let q1 = i32::from(plane[pos + step]);
        if 4_i32 * (p0 - q0).abs() + (p1 - q1).abs() <= limit {
            taps2(plane, pos, step);
        }
    }
}

fn strength(raw_level: i32, sharpness: i32) -> Strength {
    let level = raw_level.clamp(0_i32, 63_i32);
    if level == 0_i32 {
        return Strength {
            hev: 0,
            inner: false,
            interior: 0,
            limit: 0,
        };
    }
    let mut shifted = level;
    if sharpness > 0_i32 {
        shifted >>= if sharpness > 4_i32 { 2_i32 } else { 1_i32 };
        shifted = shifted.min(9_i32 - sharpness);
    }
    let interior = shifted.max(1_i32);
    Strength {
        hev: if level >= 40 {
            2
        } else {
            i32::from(level >= 15)
        },
        inner: false,
        interior,
        limit: 2 * level + interior,
    }
}

fn taps2(plane: &mut [u8], pos: usize, step: usize) {
    let p1 = i32::from(plane[pos - 2 * step]);
    let p0 = i32::from(plane[pos - step]);
    let q0 = i32::from(plane[pos]);
    let q1 = i32::from(plane[pos + step]);
    let a = 3_i32 * (q0 - p0) + (p1 - q1).clamp(-128_i32, 127_i32);
    let a1 = ((a + 4_i32) >> 3_u32).clamp(-16_i32, 15_i32);
    let a2 = ((a + 3_i32) >> 3_u32).clamp(-16_i32, 15_i32);
    plane[pos - step] = narrow(p0 + a2);
    plane[pos] = narrow(q0 - a1);
}

fn transform(input: &[i16], buffer: &mut [u8], at: usize, stride: usize) {
    const fn mul1(value: i32) -> i32 {
        (value.wrapping_mul(20_091) >> 16_u32).wrapping_add(value)
    }
    const fn mul2(value: i32) -> i32 {
        value.wrapping_mul(35_468) >> 16_u32
    }
    let mut columns = [0_i32; 16];
    for (column, output) in columns.as_chunks_mut::<4>().0.iter_mut().enumerate() {
        let [in0, in4, in8, in12] = [0, 4, 8, 12].map(|row| i32::from(input[row + column]));
        let a = in0 + in8;
        let b = in0 - in8;
        let c = mul2(in4) - mul1(in12);
        let d = mul1(in4) + mul2(in12);
        output.copy_from_slice(&[a + d, b + c, b - c, a - d]);
    }
    for row in 0..4 {
        let dc = columns[row] + 4_i32;
        let a = dc + columns[8 + row];
        let b = dc - columns[8 + row];
        let c = mul2(columns[4 + row]) - mul1(columns[12 + row]);
        let d = mul1(columns[4 + row]) + mul2(columns[12 + row]);
        for (pixel, value) in
            buffer[at + row * stride..][..4]
                .iter_mut()
                .zip([a + d, b + c, b - c, a - d])
        {
            *pixel = narrow(i32::from(*pixel) + (value >> 3_u32));
        }
    }
}

fn upsample_row(luma: &[u8], chroma: [&[u8]; 4], line: &mut [u8], channels: usize) {
    let [near_u, near_v, far_u, far_v] = chroma;
    let width = luma.len();
    let edge = |near: &[u8], far: &[u8], index: usize| {
        (3_i32 * i32::from(near[index]) + i32::from(far[index]) + 2_i32) >> 2_u32
    };
    let pair = |near: &[u8], far: &[u8], index: usize| {
        let a = i32::from(near[index - 1]);
        let b = i32::from(near[index]);
        let c = i32::from(far[index - 1]);
        let d = i32::from(far[index]);
        [
            (((a + 3_i32 * b + 3_i32 * c + d + 8_i32) >> 3_u32) + a) >> 1_u32,
            (((3_i32 * a + b + c + 3_i32 * d + 8_i32) >> 3_u32) + b) >> 1_u32,
        ]
    };
    let mut put = |column: usize, cb: i32, cr: i32| {
        line[column * channels..column * channels + 3].copy_from_slice(&yuv_to_rgb(
            luma[column],
            cb,
            cr,
        ));
    };
    put(0, edge(near_u, far_u, 0), edge(near_v, far_v, 0));
    for index in 1..=((width - 1) >> 1_u32) {
        let [first_u, second_u] = pair(near_u, far_u, index);
        let [first_v, second_v] = pair(near_v, far_v, index);
        put(2 * index - 1, first_u, first_v);
        put(2 * index, second_u, second_v);
    }
    if width & 1 == 0 {
        let last = (width >> 1_u32) - 1;
        put(
            width - 1,
            edge(near_u, far_u, last),
            edge(near_v, far_v, last),
        );
    }
}

fn walsh(input: &[i16; 16], output: &mut [i16; 384]) {
    let mut rows = [0_i32; 16];
    for column in 0..4 {
        let [in0, in4, in8, in12] = [0, 4, 8, 12].map(|row| i32::from(input[row + column]));
        let a0 = in0 + in12;
        let a1 = in4 + in8;
        let a2 = in4 - in8;
        let a3 = in0 - in12;
        rows[column] = a0 + a1;
        rows[8 + column] = a0 - a1;
        rows[4 + column] = a3 + a2;
        rows[12 + column] = a3 - a2;
    }
    for (row, values) in rows.as_chunks::<4>().0.iter().enumerate() {
        let dc = values[0] + 3_i32;
        let a0 = dc + values[3];
        let a1 = values[1] + values[2];
        let a2 = values[1] - values[2];
        let a3 = dc - values[3];
        let base = row * 64;
        output[base] = wrap16((a0 + a1) >> 3_u32);
        output[base + 16] = wrap16((a3 + a2) >> 3_u32);
        output[base + 32] = wrap16((a0 - a1) >> 3_u32);
        output[base + 48] = wrap16((a3 - a2) >> 3_u32);
    }
}

const fn wrap16(value: i32) -> i16 {
    let [low, high, _, _] = value.to_le_bytes();
    i16::from_le_bytes([low, high])
}

fn yuv_to_rgb(luma: u8, cb: i32, cr: i32) -> [u8; 3] {
    let scaled = (i32::from(luma) * 19_077_i32) >> 8_u32;
    [
        narrow((scaled + ((cr * 26_149) >> 8_u32) - 14_234) >> 6_u32),
        narrow((scaled - ((cb * 6_419) >> 8_u32) - ((cr * 13_320) >> 8_u32) + 8_708) >> 6_u32),
        narrow((scaled + ((cb * 33_050) >> 8_u32) - 17_685) >> 6_u32),
    ]
}
