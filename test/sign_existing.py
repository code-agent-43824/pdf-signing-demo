#!/usr/bin/env python3
"""Sign a PDF the way other programs do, for the checks of existing signatures."""

import sys
from pathlib import Path

from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter
from pyhanko.sign import fields, signers

VARIANTS = {
    'sha1': {'md_algorithm': 'sha1'},
    'no-changes': {
        'md_algorithm': 'sha256',
        'subfilter': fields.SigSeedSubFilter.PADES,
        'certify': True,
        'docmdp_permissions': fields.MDPPerm.NO_CHANGES,
    },
    'filling-allowed': {
        'md_algorithm': 'sha256',
        'subfilter': fields.SigSeedSubFilter.PADES,
        'certify': True,
        'docmdp_permissions': fields.MDPPerm.FILL_FORMS,
    },
}


def main():
    variant = sys.argv[1]
    source, certificate, key, output = map(Path, sys.argv[2:6])
    signer = signers.SimpleSigner.load(key_file=str(key), cert_file=str(certificate))
    metadata = signers.PdfSignatureMetadata(field_name='Author', **VARIANTS[variant])
    with source.open('rb') as stream:
        signed = signers.sign_pdf(IncrementalPdfFileWriter(stream), metadata, signer=signer)
    output.write_bytes(signed.getvalue())


if __name__ == '__main__':
    main()
