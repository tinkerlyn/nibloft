#!/usr/bin/env python3
"""Generate the four-page test PDF using only the Python standard library."""

from pathlib import Path
import random
import zlib

objects = []


def add(content):
    objects.append(content.encode('ascii') if isinstance(content, str) else content)
    return len(objects)


def stream(payload, options=''):
    return f'<< /Length {len(payload)} {options} >>\nstream\n'.encode() + payload + b'\nendstream'


def raster():
    width, height = 277, 413
    randomizer = random.Random(603)
    pixels = bytearray()
    for y in range(height):
        for x in range(width):
            shade = 231 if x <= 8 or x >= 269 else 248
            shade -= randomizer.randrange(7)
            if 24 < x < 249 and 20 < y < 91 and (y % 14 < 2 or x % 45 < 2):
                shade = 170
            if 26 < x < 246 and 128 < y < 357 and y % 16 < 2 and (x // 7 + y // 16 * 3) % 8 != 0:
                shade = 114 + randomizer.randrange(45)
            pixels.append(shade)
    return stream(zlib.compress(pixels), f'/Type /XObject /Subtype /Image /Width {width} /Height {height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode')


add('<< /Type /Catalog /Pages 2 0 R >>')
add('')
font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
image = add(raster())
pages = []
for ordinal, (title, rotation, media, crop) in enumerate([
    ('Normal page', 0, (0, 0, 600, 780), None),
    ('Rotated page', 90, (0, 0, 600, 780), None),
    ('Cropped page', 180, (-20, -40, 710, 810), (45, 70, 635, 730)),
    ('Scanned page', 270, (0, 0, 391, 617), None),
], 1):
    left, bottom, right, top = crop or media
    width, height = right - left, top - bottom
    ops = []
    if ordinal == 4:
        ops.append(f'q {width} 0 0 {height} {left} {bottom} cm /Scan Do Q')
    ops += [
        '0.91 0.94 0.98 rg',
        f'{left+width*0.075} {bottom+height*0.83} {width*0.85} {height*0.12} re f',
        '0.13 0.21 0.33 rg',
        f'BT /F1 23 Tf {left+width*0.1} {bottom+height*0.89} Td ({title}) Tj ET',
        f'BT /F1 12 Tf {left+width*0.1} {bottom+height*0.85} Td (Nibloft ink sample  /  {ordinal} of 4) Tj ET',
        '0.35 0.43 0.52 RG 1 w',
        f'{left+width*0.1} {bottom+height*0.18} {width*0.8} {height*0.62} re S',
    ]
    for row in (0.25, 0.35, 0.45, 0.55, 0.65, 0.75):
        y = bottom + height * row
        ops.append(f'0.83 0.86 0.91 RG 0.5 w {left+width*0.1} {y} m {left+width*0.9} {y} l S')
    content = add(stream('\n'.join(ops).encode()))
    page = f'<< /Type /Page /Parent 2 0 R /MediaBox [{" ".join(map(str, media))}] /Rotate {rotation} '
    if crop:
        page += f'/CropBox [{" ".join(map(str, crop))}] '
    page += f'/Contents {content} 0 R /Resources << /Font << /F1 {font} 0 R >> /XObject << /Scan {image} 0 R >> >> >>'
    pages.append(add(page))
objects[1] = f'<< /Type /Pages /Count {len(pages)} /Kids [{" ".join(f"{page} 0 R" for page in pages)}] >>'.encode()

output = bytearray(b'%PDF-1.4\n%\xd3\xf4\xcc\xe1\n')
offsets = [0]
for index, content in enumerate(objects, 1):
    offsets.append(len(output))
    output.extend(f'{index} 0 obj\n'.encode() + content + b'\nendobj\n')
xref = len(output)
output.extend(f'xref\n0 {len(offsets)}\n0000000000 65535 f \n'.encode())
for offset in offsets[1:]:
    output.extend(f'{offset:010d} 00000 n \n'.encode())
output.extend(f'trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode())
path = Path(__file__).resolve().parents[2] / 'modules/study-ink/ios/Resources/Sample.pdf'
path.write_bytes(output)
