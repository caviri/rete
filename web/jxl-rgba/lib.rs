//! The playground's JPEG XL fallback (web/playground-src/app.js): decodes a whole
//! picture with jxl-oxide to 8-bit sRGB RGBA, which the page's worker turns into
//! an `ImageData`. The npm build of jxl-oxide only hands back a PNG, and encoding
//! that PNG (then decoding it again in the browser) was most of the time spent.

use jxl_oxide::{EnumColourEncoding, JxlImage, RenderingIntent};
use wasm_bindgen::prelude::*;
use wasm_bindgen::Clamped;

/// A decoded picture: its size after orientation, and its pixels.
#[wasm_bindgen]
pub struct Rgba {
    width: u32,
    height: u32,
    pixels: Vec<u8>,
}

#[wasm_bindgen]
impl Rgba {
    #[wasm_bindgen(getter)]
    pub fn width(&self) -> u32 {
        self.width
    }

    #[wasm_bindgen(getter)]
    pub fn height(&self) -> u32 {
        self.height
    }

    /// The pixels row by row, four bytes each (straight alpha), as the
    /// `Uint8ClampedArray` an `ImageData` takes. Moves them out: call it once.
    #[wasm_bindgen(js_name = takePixels)]
    pub fn take_pixels(&mut self) -> Clamped<Vec<u8>> {
        Clamped(std::mem::take(&mut self.pixels))
    }
}

/// Decode a complete JPEG XL file (a bare codestream or the container): its
/// first frame, oriented, converted to sRGB (grey sRGB for a grey picture).
#[wasm_bindgen]
pub fn decode(bytes: &[u8]) -> Result<Rgba, String> {
    let mut image = JxlImage::builder().read(bytes).map_err(|e| e.to_string())?;
    if image.num_loaded_keyframes() == 0 {
        return Err(String::from("not a complete JPEG XL file"));
    }
    let intent = RenderingIntent::Relative;
    image.request_color_encoding(if image.image_header().metadata.grayscale() {
        EnumColourEncoding::gray_srgb(intent)
    } else {
        EnumColourEncoding::srgb(intent)
    });
    let render = image.render_frame(0).map_err(|e| e.to_string())?;
    let mut stream = render.stream();
    let (width, height, channels) = (stream.width(), stream.height(), stream.channels());
    let n = (width as usize)
        .checked_mul(height as usize)
        .ok_or("picture too large")?;
    let mut buf = vec![
        0u8;
        n.checked_mul(channels as usize)
            .ok_or("picture too large")?
    ];
    stream.write_to_buffer(&mut buf);
    let pixels = match channels {
        4 => buf,
        3 => expand(&buf, 3, |p, o| o.copy_from_slice(&[p[0], p[1], p[2], 255])),
        2 => expand(&buf, 2, |p, o| o.copy_from_slice(&[p[0], p[0], p[0], p[1]])),
        1 => expand(&buf, 1, |p, o| o.copy_from_slice(&[p[0], p[0], p[0], 255])),
        c => return Err(format!("{c} colour channels after conversion to sRGB")),
    };
    Ok(Rgba {
        width,
        height,
        pixels,
    })
}

fn expand(buf: &[u8], from: usize, f: impl Fn(&[u8], &mut [u8])) -> Vec<u8> {
    let mut out = vec![0u8; buf.len() / from * 4];
    for (p, o) in buf.chunks_exact(from).zip(out.chunks_exact_mut(4)) {
        f(p, o);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{decode, Rgba};

    fn px(r: &Rgba, x: u32, y: u32) -> [u8; 4] {
        let i = ((y * r.width + x) * 4) as usize;
        r.pixels[i..i + 4].try_into().unwrap()
    }

    fn near(got: [u8; 4], want: [u8; 4], tol: u8) -> bool {
        got.iter().zip(want).all(|(a, b)| a.abs_diff(b) <= tol)
    }

    /// The gate's picture (lossy, XYB): left half red, right half blue.
    #[test]
    fn a_lossy_colour_picture() {
        let r = decode(include_bytes!("testdata/red-blue.jxl")).unwrap();
        assert_eq!((r.width, r.height, r.pixels.len()), (96, 64, 96 * 64 * 4));
        for (x, want) in [(10, [220, 40, 40, 255]), (85, [40, 70, 220, 255])] {
            assert!(near(px(&r, x, 32), want, 6), "{:?} at x={x}", px(&r, x, 32));
        }
    }

    /// Lossless grey: column x is 8x, as RGB with an opaque alpha.
    #[test]
    fn grey_comes_out_as_rgba() {
        let r = decode(include_bytes!("testdata/gray.jxl")).unwrap();
        assert_eq!((r.width, r.height), (32, 16));
        for x in 0..32 {
            let v = 8 * x as u8;
            assert_eq!(px(&r, x, 7), [v, v, v, 255], "x={x}");
        }
    }

    /// Lossless colour with alpha: straight, not premultiplied.
    #[test]
    fn alpha_is_kept() {
        let r = decode(include_bytes!("testdata/alpha.jxl")).unwrap();
        assert_eq!(px(&r, 2, 2), [10, 200, 30, 128]);
        assert_eq!(px(&r, 12, 2), [10, 200, 30, 255]);
    }

    /// A JPEG in Adobe RGB (1998), recompressed with its ICC profile: it stores
    /// (177, 100, 56); only a colour-managed decode gives sRGB (200, 100, 50).
    #[test]
    fn an_icc_profile_is_converted_to_srgb() {
        let r = decode(include_bytes!("testdata/adobe-rgb.jxl")).unwrap();
        assert!(
            near(px(&r, 16, 8), [200, 100, 50, 255], 3),
            "{:?}",
            px(&r, 16, 8)
        );
    }

    /// Not JPEG XL, or cut short: an error, never a panic.
    #[test]
    fn bad_input_is_an_error() {
        assert!(decode(b"not a JPEG XL file at all").is_err());
        assert!(decode(&include_bytes!("testdata/red-blue.jxl")[..100]).is_err());
        assert!(decode(&[]).is_err());
    }
}
