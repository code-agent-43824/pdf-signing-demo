#!/usr/bin/env python3
"""Sign a PDF the way other programs do, for the checks of existing signatures."""

import sys
from pathlib import Path

from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter
from pyhanko.sign import fields, signers
from pyhanko.sign.timestamps import DummyTimeStamper

VARIANTS = {
    'sha1': {'md_algorithm': 'sha1'},
    'pss': {'md_algorithm': 'sha256', 'subfilter': fields.SigSeedSubFilter.PADES},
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
    signer = signers.SimpleSigner.load(
        key_file=str(key), cert_file=str(certificate), prefer_pss=variant == 'pss'
    )
    with source.open('rb') as stream:
        writer = IncrementalPdfFileWriter(stream)
        if variant == 'timestamp':
            timestamper = DummyTimeStamper(signer.signing_cert, signer.signing_key)
            signed = signers.PdfTimeStamper(timestamper).timestamp_pdf(writer, 'sha256')
        else:
            metadata = signers.PdfSignatureMetadata(field_name='Author', **VARIANTS[variant])
            signed = signers.sign_pdf(writer, metadata, signer=signer)
    output.write_bytes(signed.getvalue())


if __name__ == '__main__':
    main()
