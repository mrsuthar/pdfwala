# PDFWala 📄✨

## Overview

**PDFWala** is a fast Node.js library for reading PDFs: extracting text, searching, reading document info, counting pages and pulling pages out into a new file.

It has **zero dependencies**. The PDF parser, text extractor and PDF writer are all part of this package and use nothing but Node's built-in modules.

![npm version](https://img.shields.io/npm/v/pdfwala.svg)
![downloads](https://img.shields.io/npm/dm/pdfwala.svg)
![license](https://img.shields.io/npm/l/pdfwala.svg)

## 🚀 Features

- **Zero dependencies**: nothing to install besides PDFWala itself.
- **Text Extraction**: convert PDFs to text, line by line or page by page.
- **Search**: find lines containing a term, with the page and line number of each match.
- **Document Info**: title, author, dates, PDF version and more.
- **Page Management**: count pages or copy chosen pages into a new PDF.
- **Encrypted PDFs**: RC4, AES-128 and AES-256, with or without a password.
- **Damaged PDFs**: files with a broken cross-reference table are repaired on the fly.
- **File path or Buffer**: every method accepts either.
- **Custom Error Handling**: typed errors for precise handling.

## 📦 Installation

```bash
npm install pdfwala
```

## 💡 Quick Start

```javascript
const PDFKit = require('pdfwala');
const pdfKit = new PDFKit();

async function example() {
  try {
    // Parse PDF to array of lines
    const lines = await pdfKit.intoarray('document.pdf');

    // Get page count
    const pageCount = await pdfKit.getPageCount('document.pdf');

    // Search text
    const results = await pdfKit.searchText('document.pdf', 'keyword');

    // Get PDF metadata
    const metadata = await pdfKit.getMetadata('document.pdf');

    console.log({ lines, pageCount, results, metadata });
  } catch (error) {
    console.error('PDF processing error:', error);
  }
}

example();
```

Every method takes a file path or the PDF's bytes (a `Buffer`, `Uint8Array` or `ArrayBuffer`), so a PDF that came from a database, an upload or a download never has to touch the disk:

```javascript
const fs = require('fs');

const bytes = fs.readFileSync('document.pdf'); // or any Buffer you already have
const lines = await pdfKit.intoarray(bytes);
```

For a password-protected PDF, pass the password when creating the instance. Either the user or the owner password works. PDFs that are encrypted but need no password to open are handled automatically.

```javascript
const pdfKit = new PDFKit({ password: 'secret' });
```

---

## 🔍 Detailed API Documentation

### `async intoarray(input)`
Parses a PDF into an array of text lines. Pages are separated by one empty line.

```javascript
const lines = await pdfKit.intoarray('document.pdf');
// Output: ['Line 1 text', 'Line 2 text', ...]
```

---

### `async intopages(input)`
Returns the text of each page as a separate string.

```javascript
const pages = await pdfKit.intopages('document.pdf');
// Output: ['Text of page 1', 'Text of page 2', ...]
```

---

### `async getPageCount(input)`
Returns the total number of pages in a PDF. This reads only the page tree, so it is quick even on very large files.

```javascript
const pageCount = await pdfKit.getPageCount('document.pdf');
// Output: 10
```

---

### `async searchText(input, searchTerm, options = { caseSensitive: false })`
Returns the lines that contain a term.

```javascript
const results = await pdfKit.searchText('document.pdf', 'example', { caseSensitive: false });
// Output: Array of lines containing 'example'
```

---

### `async findText(input, searchTerm, options = { caseSensitive: false })`
Like `searchText`, but also tells you where each match is. Page and line numbers start at 1; the line number counts within its page.

```javascript
const matches = await pdfKit.findText('document.pdf', 'example');
// Output: [{ page: 3, line: 12, text: 'An example line' }, ...]
```

---

### `async extractPages(input, outputPath, pageNumbers)`
Copies the given pages (numbered from 1) into a new PDF, in the order given. A page may be listed more than once. Entries that are not whole numbers within the document's page range are skipped with a warning.

```javascript
await pdfKit.extractPages('input.pdf', 'output.pdf', [1, 2, 4]);
// Pages 1, 2, and 4 are saved to 'output.pdf'
```

Fonts, images, annotations and layer visibility are carried over. Links between copied pages keep working; a link to a page that was left out loses its target. Document-level features (bookmarks, form field definitions, article threads, tagging) are not copied. If the source was encrypted, the output is not.

If none of the page numbers exist in the document, nothing is written and the call fails with `InvalidPageNumbers`.

---

### `async getMetadata(input)`
Returns the text plus information about the document.

```javascript
const metadata = await pdfKit.getMetadata('document.pdf');
/*
Output:
{
  totalPages: 5,
  totalText: 'Full PDF content as text',
  textLength: 1200,
  filename: 'document.pdf',     // null when a Buffer was passed
  version: '1.7',
  encrypted: false,
  info: {
    Title: 'Annual Report',
    Author: 'Jane Doe',
    Producer: 'Some PDF Writer',
    CreationDate: "D:20240131120000+00'00'"
  }
}
*/
```

`info` holds whatever the document declares, so any of its fields may be missing.

---

### `async convertToText(input, outputPath)`
Writes the text of the PDF to a file. Without `outputPath`, returns the text instead.

```javascript
await pdfKit.convertToText('document.pdf', 'output.txt');
// PDF content saved to 'output.txt'

const text = await pdfKit.convertToText('document.pdf');
```

---

## 🛠 Error Handling

Every failure is a `PDFKitError` with a `type` field:

```javascript
const { PDFKitError } = require('pdfwala');

try {
  await pdfKit.intoarray('document.pdf');
} catch (err) {
  if (err instanceof PDFKitError && err.type === 'PasswordError') {
    // ask the user for a password
  }
}
```

| Type | Meaning |
|---|---|
| `FileNotFound` | The file does not exist, or the input is neither a path nor PDF bytes. |
| `InvalidFileType` | The path does not end in `.pdf`. |
| `PasswordError` | The PDF needs a password, or the one given is wrong. |
| `InvalidSearchTerm` | The search term is empty or not a string. |
| `InvalidOutputPath` | No output path was given to `extractPages`. |
| `InvalidPageNumbers` | `pageNumbers` is not a non-empty array. |
| `ParseError` | The data could not be read as a PDF. Raised by `intoarray` and `intopages`, and passed through by `searchText` and `convertToText`, which use them. |
| `PageCountError`, `SearchError`, `ExtractPagesError`, `MetadataError`, `ConvertToTextError` | Anything else that went wrong inside that method: an unreadable PDF, or a failure writing the output file. `err.message` has the cause. |

---

## ⚠️ Limitations

- Scanned PDFs are images of text. There is no OCR, so they yield no text.
- Text comes out in the order the PDF draws it, which for almost all documents is reading order. Right-to-left scripts (Arabic, Hebrew) are returned in that drawing order and are not re-ordered.
- Headings set with very wide letter spacing can come out with a space after every letter.
- Text inside form fields and annotations (stamps, comments) is not extracted, only page content.
- Chinese, Japanese and Korean text is read when the font carries a Unicode map, which most PDFs do. Fonts that rely only on Adobe's predefined legacy CJK encodings are not decoded.
- Certificate-based (public key) encryption is not supported.

---

## 🔼 Upgrading from 1.x

Version 2 replaces `pdf-parse` and `pdf-lib` with PDFWala's own parser. The methods and their arguments are unchanged, with these differences:

- `pdf-parse` and `pdf-lib` no longer need to be installed.
- Extracted text differs in whitespace: lines no longer start with two empty entries, and words placed separately on a line are now joined with a space.
- Ligatures such as "ﬁ" are returned as plain letters ("fi"), and no-break spaces as ordinary spaces.
- `getMetadata` returns the extra fields `version`, `encrypted` and `info`.
- A password-protected PDF now fails with the error type `PasswordError` from every method, unless the right password was given.
- A `Buffer`, `Uint8Array` or `ArrayBuffer` passed as the first argument is read as PDF data. In 1.x it was rejected as `FileNotFound`.
- `extractPages` only accepts whole numbers as page numbers. Values such as `'1'` or `1.5` are skipped with a warning.
- Files written by `extractPages` keep the PDF version of the source instead of always declaring 1.7.

---

## 🔒 Requirements

- **Node.js**: v12.0.0 or higher
- **Dependencies**: none

---

## 🧪 Tests

```bash
npm test
```

---

## 🤝 Contributing

Contributions are welcome! Please follow these steps:

1. Fork the repository.
2. Create a feature branch (`git checkout -b feature/YourFeature`).
3. Commit your changes (`git commit -m 'Add YourFeature'`).
4. Push to the branch (`git push origin feature/YourFeature`).
5. Open a pull request for review.

---

## 📝 License

Distributed under the MIT License. See `LICENSE` for details.

---

## 📌 Contact

- **Author**: Rawal Suthar  
- **Email**: rawal@suthar.dev  
- **Project Link**: [https://github.com/mrsuthar/pdfwala.git](https://github.com/mrsuthar/pdfwala.git)

---

**Happy PDF Parsing with PDFWala!** 🎉
