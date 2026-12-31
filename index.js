'use strict';

const fs = require('fs');
const path = require('path');
const { PDFDocument } = require('./lib/document');
const { extractPageText } = require('./lib/text');
const { buildPdf } = require('./lib/writer');

// Custom Error Class for more specific error handling
class PDFKitError extends Error {
    constructor(message, type = 'UnknownError') {
        super(message);
        this.name = 'PDFKitError';
        this.type = type;
    }
}

// PDF contents already in memory: a Buffer, any typed array or DataView, or an ArrayBuffer
const isBytes = input => ArrayBuffer.isView(input) || input instanceof ArrayBuffer;

function toBuffer(input) {
    if (Buffer.isBuffer(input)) return input;
    if (input instanceof ArrayBuffer) return Buffer.from(input);
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

class PDFKit {
    /**
     * @param {Object} [options]
     * @param {string} [options.password] - Password used to open encrypted PDFs
     */
    constructor(options = {}) {
        const password = options && options.password;
        this.password = password === undefined || password === null ? '' : String(password);
    }

    /**
     * Validate file path
     * @private
     * @param {string} filePath - Path to the PDF file
     * @throws {PDFKitError} If file doesn't exist or is not a PDF
     */
    _validateFilePath(filePath) {
        if (typeof filePath !== 'string' || !fs.existsSync(filePath)) {
            throw new PDFKitError(`File not found: ${filePath}`, 'FileNotFound');
        }

        const ext = path.extname(filePath).toLowerCase();
        if (ext !== '.pdf') {
            throw new PDFKitError(`Invalid file type. Expected .pdf, got ${ext}`, 'InvalidFileType');
        }
    }

    /**
     * Open a PDF from a file path or from bytes already in memory
     * @private
     * @param {string|Buffer|Uint8Array|ArrayBuffer} input - Path to the PDF file, or its contents
     * @returns {Promise<PDFDocument>} Parsed document
     */
    async _open(input) {
        let bytes;
        if (isBytes(input)) {
            bytes = toBuffer(input);
        } else {
            this._validateFilePath(input);
            bytes = await fs.promises.readFile(input);
        }
        try {
            return new PDFDocument(bytes, { password: this.password });
        } catch (err) {
            if (err.code === 'PASSWORD') throw new PDFKitError(err.message, 'PasswordError');
            throw err;
        }
    }

    /**
     * Extract the text of every page
     * @private
     * @param {PDFDocument} doc - Parsed document
     * @returns {string[]} One string per page
     */
    _pageTexts(doc) {
        return doc.getPages().map(page => extractPageText(doc, page));
    }

    /**
     * Parse PDF and return text as an array of lines
     * @param {string|Buffer} filePath - Path to the PDF file, or its contents
     * @returns {Promise<string[]>} Array of lines from the PDF
     */
    async intoarray(filePath) {
        try {
            const doc = await this._open(filePath);
            return this._pageTexts(doc).join('\n\n').split('\n');
        } catch (err) {
            if (err instanceof PDFKitError) throw err;
            else throw new PDFKitError(`Failed to parse PDF: ${err.message}`, 'ParseError');
        }
    }

    /**
     * Parse PDF and return the text of each page separately
     * @param {string|Buffer} filePath - Path to the PDF file, or its contents
     * @returns {Promise<string[]>} One string per page
     */
    async intopages(filePath) {
        try {
            return this._pageTexts(await this._open(filePath));
        } catch (err) {
            if (err instanceof PDFKitError) throw err;
            else throw new PDFKitError(`Failed to parse PDF: ${err.message}`, 'ParseError');
        }
    }

    /**
     * Get total page count of the PDF
     * @param {string|Buffer} filePath - Path to the PDF file, or its contents
     * @returns {Promise<number>} Total number of pages
     */
    async getPageCount(filePath) {
        try {
            return (await this._open(filePath)).getPages().length;
        } catch (err) {
            if (err instanceof PDFKitError) throw err;
            else throw new PDFKitError(`Failed to get page count: ${err.message}`, 'PageCountError');
        }
    }

    /**
     * Search for specific text within a PDF
     * @param {string|Buffer} filePath - Path to the PDF file, or its contents
     * @param {string} searchTerm - Text to search for
     * @param {Object} [options] - Search options
     * @param {boolean} [options.caseSensitive=false] - Whether search is case-sensitive
     * @returns {Promise<string[]>} Array of lines containing the search term
     */
    async searchText(filePath, searchTerm, options = {}) {
        try {
            if (!isBytes(filePath)) this._validateFilePath(filePath);
            const { caseSensitive = false } = options || {};
            if (!searchTerm || typeof searchTerm !== 'string') {
                throw new PDFKitError('Invalid search terms provided', 'InvalidSearchTerm');
            }
            const lines = await this.intoarray(filePath);
            const needle = caseSensitive ? searchTerm : searchTerm.toLowerCase();
            const searchFunc = caseSensitive
                ? line => line.includes(needle)
                : line => line.toLowerCase().includes(needle);

            return lines.filter(searchFunc);
        } catch (err) {
            if (err instanceof PDFKitError) throw err;
            else throw new PDFKitError(`Failed to search PDF: ${err.message}`, 'SearchError');
        }
    }

    /**
     * Search a PDF and report where each match is
     * @param {string|Buffer} filePath - Path to the PDF file, or its contents
     * @param {string} searchTerm - Text to search for
     * @param {Object} [options] - Search options
     * @param {boolean} [options.caseSensitive=false] - Whether search is case-sensitive
     * @returns {Promise<Array<{page: number, line: number, text: string}>>} Matching lines with
     *   their 1-based page number and 1-based line number within that page
     */
    async findText(filePath, searchTerm, options = {}) {
        try {
            if (!isBytes(filePath)) this._validateFilePath(filePath);
            const { caseSensitive = false } = options || {};
            if (!searchTerm || typeof searchTerm !== 'string') {
                throw new PDFKitError('Invalid search terms provided', 'InvalidSearchTerm');
            }
            const needle = caseSensitive ? searchTerm : searchTerm.toLowerCase();
            const matches = [];
            const pages = this._pageTexts(await this._open(filePath));
            pages.forEach((pageText, pageIndex) => {
                pageText.split('\n').forEach((text, lineIndex) => {
                    if ((caseSensitive ? text : text.toLowerCase()).includes(needle)) {
                        matches.push({ page: pageIndex + 1, line: lineIndex + 1, text });
                    }
                });
            });
            return matches;
        } catch (err) {
            if (err instanceof PDFKitError) throw err;
            else throw new PDFKitError(`Failed to search PDF: ${err.message}`, 'SearchError');
        }
    }

    /**
     * Extract specific pages from a PDF and create a new PDF
     * @param {string|Buffer} inputPath - Path to the input PDF, or its contents
     * @param {string} outputPath - Path to save extracted PDF
     * @param {number[]} pageNumbers - Array of page numbers to extract (1-based)
     */
    async extractPages(inputPath, outputPath, pageNumbers) {
        try {
            if (!isBytes(inputPath)) this._validateFilePath(inputPath);

            if (!outputPath) {
                throw new PDFKitError('Invalid path provided', 'InvalidOutputPath');
            }

            if (!pageNumbers || !Array.isArray(pageNumbers) || pageNumbers.length === 0) {
                throw new PDFKitError('Invalid page numbers provided', 'InvalidPageNumbers');
            }

            const doc = await this._open(inputPath);
            const pageCount = doc.getPages().length;
            const indexes = [];

            for (const pageNum of pageNumbers) {
                if (Number.isInteger(pageNum) && pageNum > 0 && pageNum <= pageCount) {
                    indexes.push(pageNum - 1);
                } else if (Number.isInteger(pageNum)) {
                    console.warn(`Page number ${pageNum} is out of range and will be skipped.`);
                } else {
                    console.warn(`${String(pageNum)} is not a valid page number and will be skipped.`);
                }
            }
            // never write (or overwrite a file with) a PDF that has no pages
            if (indexes.length === 0) {
                throw new PDFKitError(`None of the requested pages exist; the document has ${pageCount}`, 'InvalidPageNumbers');
            }

            await fs.promises.writeFile(outputPath, buildPdf(doc, indexes));
        } catch (err) {
            if (err instanceof PDFKitError) throw err;
            else throw new PDFKitError(`Failed to extract pages: ${err.message}`, 'ExtractPagesError');
        }
    }

    /**
     * Get metadata of the PDF
     * @param {string|Buffer} filePath - Path to the PDF file, or its contents
     * @returns {Promise<Object>} PDF metadata
     */
    async getMetadata(filePath) {
        try {
            const doc = await this._open(filePath);
            const text = this._pageTexts(doc).join('\n\n');
            return {
                totalPages: doc.getPages().length,
                totalText: text,
                textLength: text.length,
                filename: isBytes(filePath) ? null : path.basename(filePath),
                version: doc.version,
                encrypted: doc.crypt !== null,
                info: doc.getInfo()
            };
        } catch (err) {
            if (err instanceof PDFKitError) throw err;
            else throw new PDFKitError(`Failed to get metadata: ${err.message}`, 'MetadataError');
        }
    }

    /**
     * Convert PDF to plain text file
     * @param {string|Buffer} inputPath - Path to the input PDF, or its contents
     * @param {string} outputPath - Path to save text file
     * @returns {Promise<string>} Converted text or writes to file
     */
    async convertToText(inputPath, outputPath) {
        try {
            if (!isBytes(inputPath)) this._validateFilePath(inputPath);
            const lines = await this.intoarray(inputPath);
            if (outputPath) {
                await fs.promises.writeFile(outputPath, lines.join('\n'));
                return '';
            }
            return lines.join('\n');
        } catch (err) {
            if (err instanceof PDFKitError) throw err;
            else throw new PDFKitError(`Failed to convert PDF to text: ${err.message}`, 'ConvertToTextError');
        }
    }
}

module.exports = PDFKit;
module.exports.PDFKit = PDFKit;
module.exports.PDFKitError = PDFKitError;
