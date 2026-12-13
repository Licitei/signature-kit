import random

FIRST_F = ["Maria", "Ana", "Juliana", "Fernanda", "Patrícia", "Luciana", "Camila", "Beatriz", "Larissa", "Renata",
           "Helena", "Cecília", "Isadora", "Simone", "Débora"]
FIRST_M = ["João", "Pedro", "Lucas", "Rafael", "Gustavo", "Thiago", "Marcelo", "Rodrigo", "Eduardo", "Felipe",
           "Otávio", "Vinícius", "Joaquim", "Leandro", "Caio"]
MIDDLE_F = ["Aparecida", "Cristina", "Luiza", "Eduarda", "Carolina", "Vitória", ""]
MIDDLE_M = ["Henrique", "Augusto", "Antônio", "Gabriel", "José", "Eduardo", ""]
LAST = [
    "Souza", "Oliveira", "Pereira", "Lima", "Carvalho", "Ferreira", "Rodrigues", "Almeida", "Nascimento", "Araújo",
    "Ribeiro", "Martins", "Rocha", "Barbosa", "Teixeira", "Moreira", "Cardoso", "Correia", "Pinheiro", "Fontana",
    "Zanella", "Bittencourt", "Schmitt", "Vieira", "Tavares",
]
COMPANY_A = ["Alfa", "Ipê", "Araucária", "Serra Azul", "Litoral", "Horizonte", "Cerrado", "Vértice", "Guaraná", "Pampa", "Boto", "Jacarandá"]
COMPANY_B = ["Tecnologia", "Engenharia", "Serviços", "Comércio de Materiais", "Consultoria", "Construções", "Soluções Ambientais", "Informática"]
COMPANY_C = ["Ltda.", "S.A.", "EIRELI", "ME", "Ltda. EPP"]
CITIES = [
    ("Florianópolis", "SC"), ("Curitiba", "PR"), ("Porto Alegre", "RS"), ("São Paulo", "SP"), ("Belo Horizonte", "MG"),
    ("Recife", "PE"), ("Salvador", "BA"), ("Goiânia", "GO"), ("Manaus", "AM"), ("Joinville", "SC"), ("Londrina", "PR"),
    ("Campinas", "SP"), ("Natal", "RN"), ("Cuiabá", "MT"),
]
AGENCIES = [
    "Prefeitura Municipal de Nova Esperança do Sul", "Secretaria de Estado da Administração Fictícia",
    "Consórcio Intermunicipal do Vale Imaginário", "Câmara Municipal de Santa Aurora", "Fundação Municipal de Saúde de Rio Claro do Oeste",
]
MONTHS = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"]

OBJECTS = [
    "prestação de serviços de manutenção preventiva e corretiva de equipamentos de informática",
    "fornecimento de material de expediente para as unidades administrativas",
    "locação de imóvel não residencial destinado ao funcionamento de unidade de atendimento",
    "prestação de serviços de limpeza, conservação e higienização predial",
    "desenvolvimento e sustentação de sistema de gestão documental",
    "fornecimento de gêneros alimentícios para a merenda escolar",
    "consultoria técnica em engenharia de tráfego",
]

CLAUSE_TITLES = [
    "DO OBJETO", "DO PRAZO DE VIGÊNCIA", "DO VALOR E DA FORMA DE PAGAMENTO", "DAS OBRIGAÇÕES DA CONTRATANTE",
    "DAS OBRIGAÇÕES DA CONTRATADA", "DA DOTAÇÃO ORÇAMENTÁRIA", "DAS PENALIDADES", "DA RESCISÃO", "DA FISCALIZAÇÃO",
    "DO REAJUSTE", "DA PROTEÇÃO DE DADOS PESSOAIS", "DA CONFIDENCIALIDADE", "DAS DISPOSIÇÕES GERAIS", "DO FORO",
]

SENTENCES = [
    "As partes ajustam entre si o presente instrumento, que se regerá pelas cláusulas e condições a seguir descritas.",
    "O prazo poderá ser prorrogado mediante termo aditivo, desde que haja interesse das partes e disponibilidade orçamentária.",
    "O pagamento será efetuado em até trinta dias contados do recebimento definitivo, mediante apresentação da nota fiscal.",
    "A fiscalização da execução será exercida por servidor especialmente designado, que anotará as ocorrências em registro próprio.",
    "O descumprimento total ou parcial das obrigações sujeitará a parte infratora às sanções previstas na legislação aplicável.",
    "Os valores serão reajustados anualmente pela variação acumulada do índice oficial de preços ao consumidor amplo.",
    "A CONTRATADA manterá durante toda a execução as condições de habilitação e qualificação exigidas na contratação.",
    "Os dados pessoais eventualmente tratados serão utilizados exclusivamente para a finalidade prevista neste instrumento.",
    "Nenhuma das partes poderá ceder ou transferir, total ou parcialmente, os direitos e obrigações aqui assumidos.",
    "As comunicações entre as partes serão realizadas por escrito, admitindo-se o uso de correio eletrônico institucional.",
    "Fica vedada a subcontratação do objeto, salvo autorização prévia e expressa da CONTRATANTE.",
    "As despesas decorrentes correrão à conta da dotação orçamentária consignada no exercício corrente.",
    "Eventuais omissões serão resolvidas de comum acordo, observados os princípios gerais de direito.",
    "A rescisão poderá ocorrer por ato unilateral, amigável ou judicial, assegurados o contraditório e a ampla defesa.",
    "A CONTRATANTE prestará as informações e os esclarecimentos que venham a ser solicitados pela CONTRATADA.",
    "Os serviços serão executados de segunda a sexta-feira, em horário comercial, salvo necessidade justificada.",
]


def cpf(rng):
    d = [rng.randint(0, 9) for _ in range(9)]
    if len(set(d)) == 1:
        d[0] = (d[0] + 1) % 10
    for n in (10, 11):
        s = sum(v * w for v, w in zip(d, range(n, 1, -1)))
        r = (s * 10) % 11
        d.append(0 if r == 10 else r)
    raw = "".join(map(str, d))
    return raw, f"{raw[0:3]}.{raw[3:6]}.{raw[6:9]}-{raw[9:11]}"


def cnpj(rng):
    d = [rng.randint(0, 9) for _ in range(8)] + [0, 0, 0, 1]
    for weights in ([5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2], [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]):
        s = sum(v * w for v, w in zip(d, weights))
        r = s % 11
        d.append(0 if r < 2 else 11 - r)
    raw = "".join(map(str, d))
    return raw, f"{raw[0:2]}.{raw[2:5]}.{raw[5:8]}/{raw[8:12]}-{raw[12:14]}"


def person_name(rng, used):
    while True:
        female = rng.random() < 0.5
        first = rng.choice(FIRST_F if female else FIRST_M)
        middle = rng.choice(MIDDLE_F if female else MIDDLE_M)
        last = rng.sample(LAST, 2)
        name = " ".join(p for p in [first, middle, "de" if rng.random() < 0.3 else "", last[0], last[1]] if p)
        if name not in used:
            used.add(name)
            return name


def company_name(rng, used):
    while True:
        name = f"{rng.choice(COMPANY_A)} {rng.choice(COMPANY_B)} {rng.choice(COMPANY_C)}"
        if name not in used:
            used.add(name)
            return name


def city(rng):
    return rng.choice(CITIES)


def paragraph(rng, n=None):
    n = n or rng.randint(2, 4)
    return " ".join(rng.sample(SENTENCES, n))


def clauses(rng, count):
    titles = rng.sample(CLAUSE_TITLES, min(count, len(CLAUSE_TITLES)))
    ordinal = ["PRIMEIRA", "SEGUNDA", "TERCEIRA", "QUARTA", "QUINTA", "SEXTA", "SÉTIMA", "OITAVA", "NONA", "DÉCIMA",
               "DÉCIMA PRIMEIRA", "DÉCIMA SEGUNDA", "DÉCIMA TERCEIRA", "DÉCIMA QUARTA"]
    return [(f"CLÁUSULA {ordinal[i]} – {t}", paragraph(rng)) for i, t in enumerate(titles)]


def date_text(rng):
    return f"{rng.randint(1, 28)} de {rng.choice(MONTHS)} de 2026"
