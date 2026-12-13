import type { TrustStoreSource } from "./trust-store.js";

export const icpBrasilTrustStoreSource: TrustStoreSource = {
  id: "icp-brasil",
  version: "2026-12-08",
  source: "https://acraiz.icpbrasil.gov.br/credenciadas/RAIZ/",
  retrievedAt: "2026-12-08",
  anchors: [
    {
      id: "icp-brasil-v5",
      name: "Autoridade Certificadora Raiz Brasileira v5",
      kind: "icpBrasil",
      sha256: "caa53fc6091c6951887c976e378f6ef89aa6377c55d97b6475422b71ed7e9b17",
      notAfter: "2029-03-02T23:59:38.000Z",
      source: "https://acraiz.icpbrasil.gov.br/credenciadas/RAIZ/ICP-Brasilv5.crt",
      certificate:
        "MIIGoTCCBImgAwIBAgIBATANBgkqhkiG9w0BAQ0FADCBlzELMAkGA1UEBhMCQlIxEzARBgNVBAoMCklDUC1CcmFz" +
        "aWwxPTA7BgNVBAsMNEluc3RpdHV0byBOYWNpb25hbCBkZSBUZWNub2xvZ2lhIGRhIEluZm9ybWFjYW8gLSBJVEkx" +
        "NDAyBgNVBAMMK0F1dG9yaWRhZGUgQ2VydGlmaWNhZG9yYSBSYWl6IEJyYXNpbGVpcmEgdjUwHhcNMTYwMzAyMTMw" +
        "MTM4WhcNMjkwMzAyMjM1OTM4WjCBlzELMAkGA1UEBhMCQlIxEzARBgNVBAoMCklDUC1CcmFzaWwxPTA7BgNVBAsM" +
        "NEluc3RpdHV0byBOYWNpb25hbCBkZSBUZWNub2xvZ2lhIGRhIEluZm9ybWFjYW8gLSBJVEkxNDAyBgNVBAMMK0F1" +
        "dG9yaWRhZGUgQ2VydGlmaWNhZG9yYSBSYWl6IEJyYXNpbGVpcmEgdjUwggIiMA0GCSqGSIb3DQEBAQUAA4ICDwAw" +
        "ggIKAoICAQD3LXgabUWsF+gUXw/6YODeF2XkqEyfk3VehdsIx+3/ERgdjCS/ouxYR0Epi2hdoMUVJDNf3XQfjAWX" +
        "JyCoTneHYAl2McMdvoqtLB2ileQlJiis0fTtYTJayee9BAIdIrCor1Lc0vozXCpDtq5nTwhjIocaZtcuFsdrkl+n" +
        "bfYxl5m7vjTkTMS6j8ffjmFzbNPDlJuV3Vy7AzapPVJrMl6UHPXCHMYMzl0KxR/47S5XGgmLYkYt8bNCHA3fg07y" +
        "+Gtvgu+SNhMPwWKIgwhYw+9vErOnavRhOimYo4M2AwNpNK0OKLI7Im5V094jFp4Ty+mlmfQH00k8nkSUEN+1TGGk" +
        "hv16c2hukbx9iCfbmk7im2hGKjQA8eH64VPYoS2qdKbPbd3xDDHN2croYKpy2U2oQTVBSf9hC3o6fKo3zp0U3dNi" +
        "w7ZgWKS9UwP31Q0gwgB1orZgLuF+LIppHYwxcTG/AovNWa4sTPukMiX2L+p7uIHExTZJJU4YoDacQh/mfbPIz326" +
        "1He4YFmQ35sfw3eKHQSOLyiVfev/n0l/r308PijEd+d+Hz5RmqIzS8jYXZIeJxym4mEjE1fKpeP56Ea52LlIJ8Zq" +
        "sJ3xzHWu3WkAVz4hMqrX6BPMGW2IxOuEUQyIaCBg1lI6QLiPMHvo2/J7gu4YfqRcH6i27W3HyzamEQIDAQABo4H1" +
        "MIHyME4GA1UdIARHMEUwQwYFYEwBAQAwOjA4BggrBgEFBQcCARYsaHR0cDovL2FjcmFpei5pY3BicmFzaWwuZ292" +
        "LmJyL0RQQ2FjcmFpei5wZGYwPwYDVR0fBDgwNjA0oDKgMIYuaHR0cDovL2FjcmFpei5pY3BicmFzaWwuZ292LmJy" +
        "L0xDUmFjcmFpenY1LmNybDAfBgNVHSMEGDAWgBRpqL512cTvbOcTReRhbuVo+LZAXjAdBgNVHQ4EFgQUaai+ddnE" +
        "72znE0XkYW7laPi2QF4wDwYDVR0TAQH/BAUwAwEB/zAOBgNVHQ8BAf8EBAMCAQYwDQYJKoZIhvcNAQENBQADggIB" +
        "ABRt2/JiWapef7o/plhR4PxymlMIp/JeZ5F0BZ1XafmYpl5g6pRokFrIRMFXLyEhlgo51I05InyCc9Td6UXjlsOA" +
        "STc/LRavyjB/8NcQjlRYDh6xf7OdP05mFcT/0+6bYRtNgsnUbr10pfsK/UzyUvQWbumGS57hCZrAZOyd9MzukiF/" +
        "azAa6JfoZk2nDkEudKOY8tRyTpMmDzN5fufPSC3v7tSJUqTqo5z7roN/FmckRzGAYyz5XulbOc5/UsAT/tk+KP/c" +
        "lbbqd/hhevmmdJclLr9qWZZcOgzuFU2YsgProtVu0fFNXGr6KK9fu44pOHajmMsTXK3X7r/Pwh19kFRow5F3RQMU" +
        "ZC6Re0YLfXh+ypnUSCzA+uL4JPtHIGyvkbWiulkustpOKUSVwBPzvA2sQUOvqdbAR7C8jcHYFJMuK2HZFji7pxcW" +
        "Wab/NKsFcJ3sluDjmhizpQaxbYTfAVXu3q8yd0su/BHHhBpteyHvYyyz0Eb9LUysR2cMtWvfPU6vnoPgYvOGO1Cz" +
        "iyGEsgKULkCH4o2Vgl1gQuKWO4V68rFW8a/jvq28sbY+y/Ao0I5ohpnBcQOAawiFbz6yJtObajYMuztDDP8oY656" +
        "EuuJXBJhuKAJPI/7WDtgfV8ffOh/iQGQATVMtgDN0gv8bn5NdUX8UMNX1sHhU3H1UpoW",
    },
    {
      id: "icp-brasil-v10",
      name: "Autoridade Certificadora Raiz Brasileira v10",
      kind: "icpBrasil",
      sha256: "6e0bff069a26994c15de2c4888cc54af84882e5495b7fbf66be9ccffec7489f6",
      notAfter: "2032-07-01T12:00:59.000Z",
      source: "https://acraiz.icpbrasil.gov.br/credenciadas/RAIZ/ICP-Brasilv10.crt",
      certificate:
        "MIIGrDCCBJSgAwIBAgIJANLVi0S/gZNCMA0GCSqGSIb3DQEBDQUAMIGYMQswCQYDVQQGEwJCUjETMBEGA1UECgwK" +
        "SUNQLUJyYXNpbDE9MDsGA1UECww0SW5zdGl0dXRvIE5hY2lvbmFsIGRlIFRlY25vbG9naWEgZGEgSW5mb3JtYWNh" +
        "byAtIElUSTE1MDMGA1UEAwwsQXV0b3JpZGFkZSBDZXJ0aWZpY2Fkb3JhIFJhaXogQnJhc2lsZWlyYSB2MTAwHhcN" +
        "MTkwNzAxMTkxNTU5WhcNMzIwNzAxMTIwMDU5WjCBmDELMAkGA1UEBhMCQlIxEzARBgNVBAoMCklDUC1CcmFzaWwx" +
        "PTA7BgNVBAsMNEluc3RpdHV0byBOYWNpb25hbCBkZSBUZWNub2xvZ2lhIGRhIEluZm9ybWFjYW8gLSBJVEkxNTAz" +
        "BgNVBAMMLEF1dG9yaWRhZGUgQ2VydGlmaWNhZG9yYSBSYWl6IEJyYXNpbGVpcmEgdjEwMIICIjANBgkqhkiG9w0B" +
        "AQEFAAOCAg8AMIICCgKCAgEAk3AxKl1ZtP0pNyjChqO7qNkn+/sClZeqiV/Kd7KnnbkDbI2y3VWcUG7feCE/deIx" +
        "ot6GH6JXncRG794UZl+4doD0D0/cEwBd4DvrDSZm0RT40xhmYYOTxZDJxv+coTHdmsT5aNmSkktfjzYX4HQHh/7M" +
        "em+kTOpT/3E4K6B7KVs9HkOT7nXx5yU1qYbVWqI0qpJM9mOTSFx8C9HiKcHvLCvt1ioXKPAmFuHPkayOcXP2MXeb" +
        "+VRNjWKU4E+L2t5uZPKVx1M/9i1DztlLb4K8OfYgGaPDUSF1sxnoGk5qZHLleO6KjCpmuQepmgsBvxi2YNO7X2YU" +
        "wQQx1AXNSolgtkAR5gt+1WzxhbFUhItQqlhqxgWHefLmiT5T/Ctz/P2v+zSO4efkkIzsi1iwD+ypZvM2lnIvB24R" +
        "cSN6jzmCahLPX4CwjwIK6JsSoMVxIhpZHCguUP4LXqP8IWUZ6WgS/4zB7B9E0EICl2rM1PRy+6ulv+ZOW256e8a0" +
        "pijUB+hXM1msUq9L92476FAAX8va3sP7+Uut94+bGHmubcTLImWUPrxNT7QyrvE3FyHicfiHioeFL2oV4cXTLZrE" +
        "q2wS8R4PKPdSzNn5Z9e2uMEGYQaSNO+OwvVycpIhOBOqrm12wJ9ZhWKtM5UOo34/o37r5ZBITYXAGbhqQDB9mWXw" +
        "H+0CAwEAAaOB9jCB8zBOBgNVHSAERzBFMEMGBWBMAQEAMDowOAYIKwYBBQUHAgEWLGh0dHA6Ly9hY3JhaXouaWNw" +
        "YnJhc2lsLmdvdi5ici9EUENhY3JhaXoucGRmMEAGA1UdHwQ5MDcwNaAzoDGGL2h0dHA6Ly9hY3JhaXouaWNwYnJh" +
        "c2lsLmdvdi5ici9MQ1JhY3JhaXp2MTAuY3JsMB8GA1UdIwQYMBaAFHTzfv/8n1N68Xzrqz6kptoYukVjMB0GA1Ud" +
        "DgQWBBR0837//J9TevF866s+pKbaGLpFYzAPBgNVHRMBAf8EBTADAQH/MA4GA1UdDwEB/wQEAwIBBjANBgkqhkiG" +
        "9w0BAQ0FAAOCAgEAeCNhBSuy/Ih/T+1VOtAJju85SrtoE3vET1qXASpmjQllDHG/ph7VFNRAkC+gha+BCbjoA5oJ" +
        "/8wwl+Qdp1KGz6nXXFTLx3osU+kjm0srmBf9nyXHPqvFyvBeB0A7sYb7TmII9GKD20oCxsdkccR/oE/JuTaNnGq0" +
        "GYZ2aDb5v62uLi21Y6P9UBiTxZqQ4ojWET6kXNjlK238jpXv17FR8Sg3VusCvX7Q8eJkavvHHZDeWck2fSA+ycAc" +
        "2JeL2Z0BMSxGWpH32WM9J8+6XqCJUXHiWEV0zCE8wDYiYC+047pTxQI/gB/FcU7jvylh98DJkQPHd/Tp6Og3ynlD" +
        "A9n9uBbxYHVRZs9vsZ/7xTFaxRe+zk8dhgKgZ/3RrcMFB5702t8LFbyuUE/kQVY6rZ0QJ9qMWQ7VPLRwRhiMeU3k" +
        "8WDJb/tBbOXHBqldTbWyQ+mpMEDWhbrzE/IED82wAuO23Tb05cYk2xC7+Izef8fSc3XdJDuPSbcDpWukzyCDtSEH" +
        "isLiGEtIbYRiPsF3czlQPsnIEVoTTCWxHCH1zYR6zScSv18Qh69qVe2J40K5jZoPGEOhq/oKhVJQAdvAFW5Odp7m" +
        "F3Tk9nivjjsctJSxY26LFiV5GRV+07SSse4ti0aOjO5PLg5SWjfcOtBG2rz02EIvQAmLcb0kGBtfdj0lW/w=",
    },
    {
      id: "icp-brasil-v11",
      name: "Autoridade Certificadora Raiz Brasileira v11",
      kind: "icpBrasil",
      sha256: "1406710058180fa4081aab3f246f1702429c552a11fa3143b84c88cb3ab8e5e7",
      notAfter: "2032-07-01T12:00:18.000Z",
      source: "https://acraiz.icpbrasil.gov.br/credenciadas/RAIZ/ICP-Brasilv11.crt",
      certificate:
        "MIIGqzCCBJOgAwIBAgIIJCtg1M1DaX8wDQYJKoZIhvcNAQENBQAwgZgxCzAJBgNVBAYTAkJSMRMwEQYDVQQKDApJ" +
        "Q1AtQnJhc2lsMT0wOwYDVQQLDDRJbnN0aXR1dG8gTmFjaW9uYWwgZGUgVGVjbm9sb2dpYSBkYSBJbmZvcm1hY2Fv" +
        "IC0gSVRJMTUwMwYDVQQDDCxBdXRvcmlkYWRlIENlcnRpZmljYWRvcmEgUmFpeiBCcmFzaWxlaXJhIHYxMTAeFw0x" +
        "OTA3MDExOTI2MThaFw0zMjA3MDExMjAwMThaMIGYMQswCQYDVQQGEwJCUjETMBEGA1UECgwKSUNQLUJyYXNpbDE9" +
        "MDsGA1UECww0SW5zdGl0dXRvIE5hY2lvbmFsIGRlIFRlY25vbG9naWEgZGEgSW5mb3JtYWNhbyAtIElUSTE1MDMG" +
        "A1UEAwwsQXV0b3JpZGFkZSBDZXJ0aWZpY2Fkb3JhIFJhaXogQnJhc2lsZWlyYSB2MTEwggIiMA0GCSqGSIb3DQEB" +
        "AQUAA4ICDwAwggIKAoICAQDvQeJBy6FC33tklKzM+KfxxyjZWxtAQrNf1IP5zOcAHZtfWAmMVryPEX0Mk+/5OfDp" +
        "2iwr1wNREHqG2PBEWLPDxjFgSZSpLT/ciHpG/DM7/IN9OgV+OWmEr7WsqeAttQIuxEBOmMx8J81GnPB3dbZ+e7lv" +
        "j/TiA18NaH/BsFyEgpBIWijUE8f2Q0AYX2pNDiwDPRKN3z4HlP3FQ8stjGp8zSZLcjOpVhAI7k9hWuEaidMWFrA6" +
        "oxJOZT2KV58kTTAln+3Oh3c4t4e495TJnC5XVge+BmLV9u215vJEjMC5Hr6nmOnpegpZmbBsVcn+wnduhVpQc7PY" +
        "/KCWxHDx/vwuRKvYgz3kv62LidzJd173vfafR9I9iXY2UXvNnrRPHEUoSiQSXKvCYjTK+J+i7QDmYdMkd/Bimc6s" +
        "yHr6P4XNMFACPVkFMqKsfcE/SXJ6Xh8tg4R8AKXokCJisEVJZLiFMkeYWl2SNkdD5s3B5erkr9etZqg5bUKOSHNX" +
        "oU3oPT9ac5jk8Z6QwoeLbKSNsFDcnKV+49N1+DGdov7BbQIo8fFai9wBV0gVd8caPIfjTe2sczmPS6S1Z+7weEgL" +
        "S8z78BfhuLLLUebu2zhB0B9NZPfT9EIOB4kWM/cgFx8FDBTR9GMawqdazc4pqN4UAxsHjbt9X1X0sNhAiifKyyFY" +
        "TQIDAQABo4H2MIHzME4GA1UdIARHMEUwQwYFYEwBAQAwOjA4BggrBgEFBQcCARYsaHR0cDovL2FjcmFpei5pY3Bi" +
        "cmFzaWwuZ292LmJyL0RQQ2FjcmFpei5wZGYwQAYDVR0fBDkwNzA1oDOgMYYvaHR0cDovL2FjcmFpei5pY3BicmFz" +
        "aWwuZ292LmJyL0xDUmFjcmFpenYxMS5jcmwwHwYDVR0jBBgwFoAUnK1i4ZftgJ5zOR7cUb7HBMvYHqkwHQYDVR0O" +
        "BBYEFJytYuGX7YCeczke3FG+xwTL2B6pMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMA0GCSqGSIb3" +
        "DQEBDQUAA4ICAQB+C+Lw1ggdNWrkEnKR0nQlQz8X2BhwL8COfCIBmO0Qdgl/RqCTLkXsWTpLpM15hk36N8JBb/Sm" +
        "AURjnw5DaycEyW0W+c4dwRJT9rRbQTNSQTpUSsI+5nDyWUJu92Gl5TptJpNNg7DJeyxPd1l/dVdfds8oqm8KMNcB" +
        "ph06Rde6doITcDJh4jxucPnWnTrIJXbp6qLaSXEcXkdjtn8UMvqtAcxT20GwlsA9dvWUmAtUXgWioeTzCeosB79/" +
        "9pdPaKaSKzWWv+MKK7Z8/HGfnIdq9VuILTX/DZvlM6z3a0JXrFygXWx5D2HiARNd6F75V73ADxIEvke86zUxJSvA" +
        "TDeDbrRgoupdYOptlGAhzn+jyEhPj9CX01qxZYeOf7VZspFsv36EbGAx7nJrbUW4ERZYm3SobSn9jbhX/jD9JZVD" +
        "lZ/7OCq15jCal3ogxOQNM8vwEZgtsxEdTF+EvrpFdLHAjbnAZr5VjELIU3VoLDAXiSUyAy3FVhFLEEBg5FveS8Wm" +
        "8PGhsJmtpAnRa3RB6g7JnRHv2vOVGfY+rCVkkCNpBUio2IWhSK9OG8DELKsg32ki4zVX5OX5Or5yXq7L7R0R9Ga8" +
        "pFhhAHqReYyJRQOiIe5v9G9pf2RGnp/LxIaQ2m+dNR/O7f67apKi55sVISTxnHYC4vz6MjovxtwxRUI/aw==",
    },
    {
      id: "icp-brasil-v12",
      name: "Autoridade Certificadora Raiz Brasileira v12",
      kind: "icpBrasil",
      sha256: "d8478e37ce19c690cf657381e68fe600e4e1a042536830f06847e03e554c4b01",
      notAfter: "2037-10-22T12:00:24.000Z",
      source: "https://acraiz.icpbrasil.gov.br/credenciadas/RAIZ/ICP-Brasilv12.crt",
      certificate:
        "MIIGrDCCBJSgAwIBAgIJAOGP9LYdB70PMA0GCSqGSIb3DQEBDQUAMIGYMQswCQYDVQQGEwJCUjETMBEGA1UECgwK" +
        "SUNQLUJyYXNpbDE9MDsGA1UECww0SW5zdGl0dXRvIE5hY2lvbmFsIGRlIFRlY25vbG9naWEgZGEgSW5mb3JtYWNh" +
        "byAtIElUSTE1MDMGA1UEAwwsQXV0b3JpZGFkZSBDZXJ0aWZpY2Fkb3JhIFJhaXogQnJhc2lsZWlyYSB2MTIwHhcN" +
        "MjQxMDIyMTQ0MTI0WhcNMzcxMDIyMTIwMDI0WjCBmDELMAkGA1UEBhMCQlIxEzARBgNVBAoMCklDUC1CcmFzaWwx" +
        "PTA7BgNVBAsMNEluc3RpdHV0byBOYWNpb25hbCBkZSBUZWNub2xvZ2lhIGRhIEluZm9ybWFjYW8gLSBJVEkxNTAz" +
        "BgNVBAMMLEF1dG9yaWRhZGUgQ2VydGlmaWNhZG9yYSBSYWl6IEJyYXNpbGVpcmEgdjEyMIICIjANBgkqhkiG9w0B" +
        "AQEFAAOCAg8AMIICCgKCAgEA5PolCsI88igf+CyoE7HeF4svWLSCE/C9XO+en7Uj6J5+zYu/G1k2kHXMvHeOrNOK" +
        "67FHxXc9n/3uhqbmJYVfm77W3Ds7dIXRhDf86x7tRIQXB9biea9NAuXcgelIw1QLwi2lF3ACdaqEfN+fdYDO6pHC" +
        "K1FCEjfIld1bNSvcUB/ah4DzPjEkJPrToYo2s9J5R6NEuzBpf0HluB+Xi/9km6OSPeJPepCCNxVsnshbOpQCCAts" +
        "oSx6zxeOWZ8WeVHWk/RZiFSNMkaJSPdlVfRkCOdvgK5nhBpLSU1giO98HDrho3FxR3mjPQ2sSda7E7fE2IqP4xTt" +
        "nS4sz5Ug9bZxcVDKX58ysavZPRj2Qh+vooxbGItRRZq81XsOhutk+p0o6HgGh4JxnmpuUdhsUQayoc/Z7AsPHpe7" +
        "NTiiJfkSIXJk3mGsrHrsh66n4SIEijKyhcykDDmSbPiLPG1IO8B9awUIYMsOeVDFei95IEK6CbKhIOqTzlcgQzQ9" +
        "YVXOzqzJ1Ok53RQq5CDcX0XAH/eJiWRyWqvyyLA1N9i46cfRF9hK/Ws/TyrM7kjp795VmjP+hnLqA4vJtx1uNApo" +
        "k24TUPDB6YLA1yb9ITz8qbcwJ1KvhgWZzWu5m8tZ+3X2OjFZDuSUo5LtyOAiEurREE50QwFlD/pOoTNNVTZ4C6Hf" +
        "r3sCAwEAAaOB9jCB8zBOBgNVHSAERzBFMEMGBWBMAQEAMDowOAYIKwYBBQUHAgEWLGh0dHA6Ly9hY3JhaXouaWNw" +
        "YnJhc2lsLmdvdi5ici9EUENhY3JhaXoucGRmMEAGA1UdHwQ5MDcwNaAzoDGGL2h0dHA6Ly9hY3JhaXouaWNwYnJh" +
        "c2lsLmdvdi5ici9MQ1JhY3JhaXp2MTIuY3JsMB8GA1UdIwQYMBaAFGrBeteSwbppTtbi88KZhIm+VXQOMB0GA1Ud" +
        "DgQWBBRqwXrXksG6aU7W4vPCmYSJvlV0DjAPBgNVHRMBAf8EBTADAQH/MA4GA1UdDwEB/wQEAwIBBjANBgkqhkiG" +
        "9w0BAQ0FAAOCAgEAFdInyigGs5T9LIzxQp9bDaAjmyIeB/LkRHlVYVedlKGIX2lTbLEKtlc/z+/dYi9vlFxhb1xu" +
        "OgDFt/Cu1lHUm/U9RVtn5HimLbYtA7TQD5FN1Jdgf24k8zwQXTa2Rv93jD3R3JmI0/mTSXEUTgyDzPwKnxxZIi4v" +
        "ltJYNqBhwaVH2+aA1FZpDWlx8iB8bKGGL7yw2+0baEuCKuxzBKaZTZwmAHbmvFys2hrTdCr/znz4yg8613WU8ebM" +
        "NYDl2OjfjBCWcpcCAsSuO+A9I+DWtxdIG9Q2DaQzXXrXrbU6cdZGMQoPogslZIYvLOnaAalhjmNz4Yq5COBJ2cXa" +
        "priMmCw+TJj/j4/SKB2EDaDzfRNY+Pea0tMHCt9bXlaSnumJT6d6ZIyQYmRnjNp+pf6Wfg9r6yiTeldfo+QnzOqn" +
        "0nRwh+ltMzMfdsyZ8CiNTf60EV4+I1pPLyZn+9nC68i4OFGYzmtO91E4/YTET2HoTIGISkcMobPdnIBW+fU8afkc" +
        "IAFEJOXdl2RzFX8DuUCHtQXVmBV5DdX04SAYIqiwUtbCnUVD344sAdY8AgjpiTR8fryJ2NmkY2srZh/RHz+VG9Fx" +
        "v4hLPdajws60RXU0Nipau8hCqDpS7mHP2IeujLbL6sxQa2iPlKWyI3ZsA+W5zVbDmNx5Lnh785pEVk8hhPg=",
    },
  ],
};
