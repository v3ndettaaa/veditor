import { PDFDocument, PDFName } from 'pdf-lib';

// Each scan is a separate uncompressed PDF object. Reuse the source pixels
// in the generator to keep fixture creation out of the renderer and timings.
export async function makePdfFixture(pages, scanned) {
  const pdf = await PDFDocument.create();
  const pixels = new Uint8Array(1024 * 1024);
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 31 + (i >> 10)) % 256;
  for (let i = 0; i < pages; i++) {
    const sheet = pdf.addPage([612, 792]);
    if (scanned) {
      const image = pdf.context.stream(pixels, {
        Type: 'XObject', Subtype: 'Image', Width: 1024, Height: 1024,
        ColorSpace: 'DeviceGray', BitsPerComponent: 8,
      });
      sheet.node.setXObject(PDFName.of('Scan'), pdf.context.register(image));
      sheet.node.addContentStream(pdf.context.register(pdf.context.stream('q 612 0 0 792 0 0 cm /Scan Do Q')));
    }
    sheet.drawText('Page ' + (i + 1), { x: 40, y: 740 });
  }
  return pdf.save();
}
