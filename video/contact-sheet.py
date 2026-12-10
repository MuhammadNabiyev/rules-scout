"""Tiles frames into one image for quick review: python video/contact-sheet.py out.png in1.png in2.png ... (2 columns)."""
import sys
from PIL import Image
out, files = sys.argv[1], sys.argv[2:]
cols = 2
rows = (len(files) + cols - 1) // cols
tw, th = 960, 540
sheet = Image.new("RGB", (tw * cols, th * rows), (255, 255, 255))
for i, f in enumerate(files):
    sheet.paste(Image.open(f).convert("RGB").resize((tw, th), Image.LANCZOS), ((i % cols) * tw, (i // cols) * th))
sheet.save(out)
