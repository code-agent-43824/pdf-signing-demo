#!/usr/bin/env python3
import json
import sys
from pathlib import Path

from asn1crypto import pem, x509
from pyhanko.pdf_utils.reader import PdfFileReader
from pyhanko.sign.validation import validate_pdf_signature, validate_pdf_timestamp
from pyhanko_certvalidator import ValidationContext


def load_certificate(path):
    payload = Path(path).read_bytes()
    if pem.detect(payload):
        _, _, payload = pem.unarmor(payload)
    return x509.Certificate.load(payload)


def main():
    if len(sys.argv) != 3:
        raise SystemExit('usage: validate_pdf.py <signed.pdf> <trusted-cert.pem>')

    cert = load_certificate(sys.argv[2])
    context = ValidationContext(trust_roots=[cert], allow_fetching=False)

    with Path(sys.argv[1]).open('rb') as source:
        reader = PdfFileReader(source)
        results = []
        for signature in reader.embedded_signatures:
            timestamp = signature.sig_object.get('/SubFilter') == '/ETSI.RFC3161'
            validate = validate_pdf_timestamp if timestamp else validate_pdf_signature
            status = validate(signature, context)
            results.append(
                {
                    'fieldName': signature.field_name,
                    'hasPdfSigningTime': '/M' in signature.sig_object,
                    'intact': bool(status.intact),
                    'valid': bool(status.valid),
                    'trusted': bool(status.trusted),
                    'bottomLine': bool(
                        status.intact and status.valid and status.trusted
                        if timestamp
                        else status.bottom_line
                    ),
                    'coverage': status.coverage.name,
                    'modificationLevel': status.modification_level.name
                    if status.modification_level is not None
                    else None,
                }
            )

    payload = {
        'ok': bool(results)
        and all(
            item['intact'] and item['valid'] and item['trusted'] and item['bottomLine']
            for item in results
        ),
        'signatures': results,
    }
    print(json.dumps(payload))
    if not payload['ok']:
        raise SystemExit(1)


if __name__ == '__main__':
    main()
