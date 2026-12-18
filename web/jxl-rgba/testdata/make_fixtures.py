"""The JPEG XL test pictures of web/jxl-rgba (lib.rs tests). Run where cjxl,
Pillow and colord's profiles are installed, from this directory:

  docker run --rm -v "$PWD:/t" -w /t debian:trixie-slim sh -c \
    'apt-get update -qq && apt-get install -y -qq libjxl-tools python3-pil colord-data \
     && python3 make_fixtures.py'

red-blue.jxl is the gate's picture (tests/gate/checks/check_jxl_cells.mjs).
"""
import base64, io, json, subprocess
from PIL import Image, ImageCms

ADOBE = "/usr/share/color/icc/colord/AdobeRGB1998.icc"
RED_BLUE = (
    "/woPBwAUiAIAKAS1nyAAABUqo4wbvJzr+fJDh8W0jesMbbVtYQljs70wSJhgBBIdY7C0YwxWxMW125aM1zwWhQW"
    "AAovBQJTZA+bawNFrLotTWIhUASa/vKhwQFyg1oBBcRc9xyT+qOgT8oOAOZXHA6pmV0B/JM4r/9EnBJBTOsIZUa+"
    "XgY3jsOwcuJ+bGVFAm5jnoJFZcm0INNIYADqZTWsG0ACCAfAUAEjHaEBJXUUNVVUDMKxCCiRmjP//M///cX4yzv/"
    "H/0+uGgBAHTPaxOqK5e9/ukMZExZUWavB3vIlPbEgHHrRL2SqR7pnwwa03A7Am98lIqnFluqBA0x7i1BfZTFbrRZb"
    "KmwCogVhfzhw70PtCQ=="
)


def cjxl(png_or_jpeg, out, *args):
    subprocess.run(["cjxl", png_or_jpeg, out, "--quiet", *args], check=True)


open("red-blue.jxl", "wb").write(base64.b64decode(RED_BLUE))

# Grey, lossless: column x has the value 8x.
g = Image.new("L", (32, 16))
g.putdata([8 * x for y in range(16) for x in range(32)])
g.save("/tmp/gray.png")
cjxl("/tmp/gray.png", "gray.jxl", "-d", "0")

# Colour with alpha, lossless: (10, 200, 30); alpha 128 on the left half.
a = Image.new("RGBA", (16, 16))
a.putdata([(10, 200, 30, 128 if x < 8 else 255) for y in range(16) for x in range(16)])
a.save("/tmp/alpha.png")
cjxl("/tmp/alpha.png", "alpha.jxl", "-d", "0")

# A JPEG in Adobe RGB (1998), its profile embedded, recompressed losslessly: the
# JPEG XL keeps the ICC profile, so only a colour-managed decoder gets sRGB
# (200, 100, 50) back.
srgb = ImageCms.createProfile("sRGB")
adobe = ImageCms.getOpenProfile(ADOBE)
to_adobe = ImageCms.buildTransform(srgb, adobe, "RGB", "RGB", renderingIntent=ImageCms.Intent.RELATIVE_COLORIMETRIC)
px = ImageCms.applyTransform(Image.new("RGB", (32, 16), (200, 100, 50)), to_adobe)
buf = io.BytesIO()
px.save(buf, "JPEG", quality=100, subsampling=0, icc_profile=open(ADOBE, "rb").read())
open("/tmp/adobe.jpg", "wb").write(buf.getvalue())
cjxl("/tmp/adobe.jpg", "adobe-rgb.jxl", "--lossless_jpeg=1")

json.dump({"adobe-rgb.jxl": {"stored": px.getpixel((0, 0)), "srgb": [200, 100, 50]}},
          open("fixtures.json", "w"), indent=1)
print("stored in Adobe RGB:", px.getpixel((0, 0)))
