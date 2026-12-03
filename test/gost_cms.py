#!/usr/bin/env python3
"""GOST R 34.10-2012 test material for the CMS verifier and normalizer.

Commands:
  rfc9215-vectors
      Verify the self-signed certificates of RFC 9215, appendix D, with the
      verifier's GOST code and print a JSON report. The certificates come from
      an independent implementation, so they check the byte order of keys,
      digests and signatures, which a CMS built by this helper cannot.
  certificate <256|512> <cert.der> <key.bin>
      Create a self-signed GOST certificate (TC26 parameter set A) and its
      private key.
  sign <content.bin> <cert.der> <key.bin> <output.der> <signature-oid>
       <absent|null> [digest-oid]
      Create a detached CMS over the content, the way a GOST provider does:
      signed attributes with Streebog, signature encoded as in RFC 9215.
"""

import base64
import importlib.util
import json
import secrets
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from asn1crypto import algos, cms, core, x509
from gostcrypto import gosthash, gostsignature

PROJECT_ROOT = Path(__file__).resolve().parents[1]

OID_GOST_2012_256_KEY = '1.2.643.7.1.1.1.1'
OID_GOST_2012_512_KEY = '1.2.643.7.1.1.1.2'
OID_STREEBOG_256 = '1.2.643.7.1.1.2.2'
OID_STREEBOG_512 = '1.2.643.7.1.1.2.3'
OID_SIGNWITHDIGEST_256 = '1.2.643.7.1.1.3.2'
OID_SIGNWITHDIGEST_512 = '1.2.643.7.1.1.3.3'

KEY_SIZES = {
    '256': {
        'mode': gostsignature.MODE_256,
        'key_oid': OID_GOST_2012_256_KEY,
        'curve_oid': '1.2.643.7.1.2.1.1.1',
        'curve_name': 'id-tc26-gost-3410-2012-256-paramSetA',
        'digest_oid': OID_STREEBOG_256,
        'certificate_signature_oid': OID_SIGNWITHDIGEST_256,
        'coordinate_size': 32,
    },
    '512': {
        'mode': gostsignature.MODE_512,
        'key_oid': OID_GOST_2012_512_KEY,
        'curve_oid': '1.2.643.7.1.2.1.2.1',
        'curve_name': 'id-tc26-gost-3410-12-512-paramSetA',
        'digest_oid': OID_STREEBOG_512,
        'certificate_signature_oid': OID_SIGNWITHDIGEST_512,
        'coordinate_size': 64,
    },
}

DIGEST_NAMES = {OID_STREEBOG_256: 'streebog256', OID_STREEBOG_512: 'streebog512'}

# RFC 9215, appendix D. D.1 uses a GOST R 34.10-2001 test curve and is left out.
RFC9215_CERTIFICATES = {
    'D.2.2 (TC26-256-A)': """
MIIBJTCB06ADAgECAgEKMAoGCCqFAwcBAQMCMBIxEDAOBgNVBAMTB0V4YW1wbGUw
IBcNMDEwMTAxMDAwMDAwWhgPMjA1MDEyMzEwMDAwMDBaMBIxEDAOBgNVBAMTB0V4
YW1wbGUwXjAXBggqhQMHAQEBATALBgkqhQMHAQIBAQEDQwAEQHQnldS+6ITd8oUP
7APqP68YROAdnaYLZFCTpV4m38OZePWWz01NDGzx0YlD2UST0WuewKFtUS0uEnzE
aRpjGOKjEzARMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoUDBwEBAwIDQQAUC02pEksJ
yw1c6Sjuh0JzoxASlJLsDik2njt5EkhXjB0OHaW+NHxvG1JWx66sIArWSsd6b1s6
DglzGOeubudp
""",
    'D.3.2 (512, test curve)': """
MIIBqjCCARagAwIBAgIBCzAKBggqhQMHAQEDAzASMRAwDgYDVQQDEwdFeGFtcGxl
MCAXDTAxMDEwMTAwMDAwMFoYDzIwNTAxMjMxMDAwMDAwWjASMRAwDgYDVQQDEwdF
eGFtcGxlMIGgMBcGCCqFAwcBAQECMAsGCSqFAwcBAgECAAOBhAAEgYDh7zDVLGEz
3dmdHVxBRVz3302LTJJbvGmvFDPRVlhRWt0hRoUMMlxbgcEzvmVaqMTUQOe5io1Z
SHsMdpa8xV0R7L53NqnsNX/y/TmTH04RTLjNo1knCsfw5/9D2UGUGeph/Sq3f12f
Y1I9O1CgT2PioM9Rt8E63CFWDwvUDMnHN6MTMBEwDwYDVR0TAQH/BAUwAwEB/zAK
BggqhQMHAQEDAwOBgQBBVwPYkvGl8/aMQ1MYmn7iB7gLVjHvnUlSmk1rVCws+hWq
LqzxH0cP3n2VSFaQPDX9j5Ve8wDZXHdTSnJKDu5wL4b6YKCBCRoj3XleHjxonuUS
o8gu4NzCZDx47qj8rNNUklWEhrIPHJ7Bl8kGmYUCYMk7y82cXDMX4ZNE4XOuNg==
""",
}

# RFC 9215, appendix E: the 512-bit test curve of the D.3 example. It is a
# test-only parameter set, registered here and never in the verifier.
RFC9215_TEST_CURVE_OID = '1.2.643.7.1.2.1.2.0'
RFC9215_TEST_CURVE_NAME = 'rfc9215-appendix-e-test-curve'
RFC9215_TEST_CURVE = {
    'p': int(
        '4531ACD1FE0023C7550D267B6B2FEE80922B14B2FFB90F04D4EB7C09B5D2D15D'
        'F1D852741AF4704A0458047E80E4546D35B8336FAC224DD81664BBF528BE6373',
        16,
    ),
    'a': 7,
    'b': int(
        '1CFF0806A31116DA29D8CFA54E57EB748BC5F377E49400FDD788B649ECA1AC43'
        '61834013B2AD7322480A89CA58E0CF74BC9E540C2ADD6897FAD0A3084F302ADC',
        16,
    ),
    'm': int(
        '4531ACD1FE0023C7550D267B6B2FEE80922B14B2FFB90F04D4EB7C09B5D2D15D'
        'A82F2D7ECB1DBAC719905C5EECC423F1D86E25EDBE23C595D644AAF187E6E6DF',
        16,
    ),
    'q': int(
        '4531ACD1FE0023C7550D267B6B2FEE80922B14B2FFB90F04D4EB7C09B5D2D15D'
        'A82F2D7ECB1DBAC719905C5EECC423F1D86E25EDBE23C595D644AAF187E6E6DF',
        16,
    ),
    'x': int(
        '24D19CC64572EE30F396BF6EBBFD7A6C5213B3B3D7057CC825F91093A68CD762'
        'FD60611262CD838DC6B60AA7EEE804E28BC849977FAC33B4B530F1B120248A9A',
        16,
    ),
    'y': int(
        '2BB312A43BD2CE6E0D020613C857ACDDCFBF061E91E5F2C3F32447C259F39B2C'
        '83AB156D77F1496BF7EB3351E1EE4E43DC1A18B91B24640B6DBB92CB1ADD371E',
        16,
    ),
}


class GostKeyParameters(core.Sequence):
    _fields = [
        ('public_key_param_set', core.ObjectIdentifier),
        ('digest_param_set', core.ObjectIdentifier, {'optional': True}),
    ]


class GostKeyAlgorithm(core.Sequence):
    _fields = [
        ('algorithm', core.ObjectIdentifier),
        ('parameters', GostKeyParameters),
    ]


class GostPublicKeyInfo(core.Sequence):
    _fields = [
        ('algorithm', GostKeyAlgorithm),
        ('public_key', core.OctetBitString),
    ]


class GostTbsCertificate(core.Sequence):
    _fields = [
        ('version', x509.Version, {'explicit': 0}),
        ('serial_number', core.Integer),
        ('signature', algos.SignedDigestAlgorithm),
        ('issuer', x509.Name),
        ('validity', x509.Validity),
        ('subject', x509.Name),
        ('subject_public_key_info', GostPublicKeyInfo),
    ]


class EssCertIdV2(core.Sequence):
    _fields = [
        ('hash_algorithm', algos.DigestAlgorithm),
        ('cert_hash', core.OctetString),
    ]


class EssCertIdV2s(core.SequenceOf):
    _child_spec = EssCertIdV2


class SigningCertificateV2(core.Sequence):
    _fields = [('certs', EssCertIdV2s)]


class GostCertificate(core.Sequence):
    _fields = [
        ('tbs_certificate', GostTbsCertificate),
        ('signature_algorithm', algos.SignedDigestAlgorithm),
        ('signature_value', core.OctetBitString),
    ]


def load_verifier():
    spec = importlib.util.spec_from_file_location(
        'verify_cms',
        PROJECT_ROOT / 'scripts' / 'verify-cms.py',
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def streebog(digest_oid, payload):
    return bytes(gosthash.new(DIGEST_NAMES[digest_oid], data=bytearray(payload)).digest())


def gost_sign(size, private_key, digest_oid, payload):
    """Return the signature as RFC 9215 encodes it: s || r, big-endian."""
    definition = KEY_SIZES[size]
    signer = gostsignature.new(
        definition['mode'],
        gostsignature.CURVES_R_1323565_1_024_2019[definition['curve_name']],
    )
    # The digest is read as a little-endian number, as the verifier does.
    r_s = bytes(signer.sign(bytearray(private_key), bytearray(streebog(digest_oid, payload)[::-1])))
    coordinate_size = definition['coordinate_size']
    return r_s[coordinate_size:] + r_s[:coordinate_size]


def create_certificate(size, cert_path, key_path):
    definition = KEY_SIZES[size]
    curve = gostsignature.CURVES_R_1323565_1_024_2019[definition['curve_name']]
    coordinate_size = definition['coordinate_size']
    private_key = (secrets.randbelow(curve['q'] - 1) + 1).to_bytes(coordinate_size, 'big')
    signer = gostsignature.new(definition['mode'], curve)
    public_key = bytes(signer.public_key_generate(bytearray(private_key)))
    # X.509 stores each coordinate little-endian.
    encoded_public_key = public_key[:coordinate_size][::-1] + public_key[coordinate_size:][::-1]
    name = x509.Name.build(
        {
            'common_name': f'Тестовый подписант ГОСТ {size}',
            'organization_name': 'PDF Signing Test',
        }
    )
    now = datetime.now(timezone.utc).replace(microsecond=0)
    parameters = {'public_key_param_set': definition['curve_oid']}
    if size == '512':
        parameters['digest_param_set'] = definition['digest_oid']
    signature_algorithm = {'algorithm': definition['certificate_signature_oid']}
    tbs = GostTbsCertificate(
        {
            'version': 'v3',
            'serial_number': secrets.randbits(63) + 1,
            'signature': signature_algorithm,
            'issuer': name,
            'validity': {
                'not_before': x509.Time({'utc_time': now - timedelta(days=1)}),
                'not_after': x509.Time({'utc_time': now + timedelta(days=2)}),
            },
            'subject': name,
            'subject_public_key_info': {
                'algorithm': {'algorithm': definition['key_oid'], 'parameters': parameters},
                'public_key': core.OctetString(encoded_public_key).dump(),
            },
        }
    )
    certificate = GostCertificate(
        {
            'tbs_certificate': tbs,
            'signature_algorithm': signature_algorithm,
            'signature_value': gost_sign(size, private_key, definition['digest_oid'], tbs.dump()),
        }
    )
    Path(cert_path).write_bytes(certificate.dump())
    Path(key_path).write_bytes(private_key)


def key_size_of(certificate):
    for size, definition in KEY_SIZES.items():
        if (
            certificate['signature_algorithm']['algorithm'].dotted
            == (definition['certificate_signature_oid'])
        ):
            return size
    raise SystemExit('not a certificate created by this helper')


def sign(content_path, cert_path, key_path, output_path, signature_oid, parameters, digest_oid):
    cert_der = Path(cert_path).read_bytes()
    certificate = x509.Certificate.load(cert_der)
    size = key_size_of(certificate)
    digest_oid = digest_oid or KEY_SIZES[size]['digest_oid']
    content = Path(content_path).read_bytes()
    signing_certificate_v2 = SigningCertificateV2(
        {
            'certs': [
                {
                    'hash_algorithm': {'algorithm': digest_oid},
                    'cert_hash': streebog(digest_oid, cert_der),
                }
            ]
        }
    )
    signed_attrs = cms.CMSAttributes(
        [
            {'type': 'content_type', 'values': ['data']},
            {'type': 'message_digest', 'values': [streebog(digest_oid, content)]},
            {
                'type': '1.2.840.113549.1.9.16.2.47',
                'values': [core.Any.load(signing_certificate_v2.dump())],
            },
        ]
    )
    signature_algorithm = {'algorithm': signature_oid}
    if parameters == 'null':
        signature_algorithm['parameters'] = core.Null()
    elif parameters != 'absent':
        raise SystemExit('parameters must be absent or null')
    signer_info = cms.SignerInfo(
        {
            'version': 'v1',
            'sid': cms.SignerIdentifier(
                {
                    'issuer_and_serial_number': {
                        'issuer': certificate.issuer,
                        'serial_number': certificate.serial_number,
                    }
                }
            ),
            'digest_algorithm': {'algorithm': digest_oid},
            'signed_attrs': signed_attrs,
            'signature_algorithm': signature_algorithm,
            # The key size fixes the hash of the signature itself; a declared
            # digest that disagrees with it makes an invalid CMS on purpose.
            'signature': gost_sign(
                size,
                Path(key_path).read_bytes(),
                KEY_SIZES[size]['digest_oid'],
                signed_attrs.dump(),
            ),
        }
    )
    signed_data = cms.SignedData(
        {
            'version': 'v1',
            'digest_algorithms': [{'algorithm': digest_oid}],
            'encap_content_info': {'content_type': 'data'},
            'certificates': [cms.CertificateChoices({'certificate': certificate})],
            'signer_infos': [signer_info],
        }
    )
    content_info = cms.ContentInfo({'content_type': 'signed_data', 'content': signed_data})
    Path(output_path).write_bytes(content_info.dump())


def check_rfc9215_vectors():
    verifier = load_verifier()
    gostsignature.CURVES_R_1323565_1_024_2019[RFC9215_TEST_CURVE_NAME] = RFC9215_TEST_CURVE
    verifier.GOST_CURVES[RFC9215_TEST_CURVE_OID] = RFC9215_TEST_CURVE_NAME
    digests = {
        OID_SIGNWITHDIGEST_256: OID_STREEBOG_256,
        OID_SIGNWITHDIGEST_512: OID_STREEBOG_512,
    }
    report = []
    for name, encoded in RFC9215_CERTIFICATES.items():
        certificate = verifier.load_certificate(base64.b64decode(''.join(encoded.split())))
        signature_oid = certificate['signature_algorithm']['algorithm'].dotted
        tbs = certificate['tbs_certificate'].dump()
        signature = certificate['signature_value'].native
        results = {}
        for label, payload in (('original', tbs), ('tampered', tbs[:-1] + bytes([tbs[-1] ^ 1]))):
            try:
                verifier.verify_gost_signature(
                    certificate,
                    signature_oid,
                    digests[signature_oid],
                    payload,
                    signature,
                )
                results[label] = 'valid'
            except verifier.VerificationError as error:
                results[label] = error.code
        report.append({'name': name, 'signatureAlgorithm': signature_oid, **results})
    sys.stdout.write(json.dumps(report))


def main():
    command = sys.argv[1] if len(sys.argv) > 1 else ''
    arguments = sys.argv[2:]
    if command == 'rfc9215-vectors' and not arguments:
        check_rfc9215_vectors()
    elif command == 'certificate' and len(arguments) == 3 and arguments[0] in KEY_SIZES:
        create_certificate(*arguments)
    elif command == 'sign' and len(arguments) in {6, 7}:
        sign(*arguments[:6], arguments[6] if len(arguments) == 7 else None)
    else:
        raise SystemExit(__doc__)


if __name__ == '__main__':
    main()
