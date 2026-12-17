# Biblioteka Narodowa dla BookOrbit

`bookorbit-provider-bnpl` to zewnętrzny provider metadanych dla BookOrbit. Wyszukuje wydania w publicznym katalogu Biblioteki Narodowej po ISBN lub po tytule i autorze. Identyfikator BN zapisany przy książce umożliwia późniejsze odświeżanie metadanych tego wydania. [Dokumentacja BN Data](https://data.bn.org.pl/docs/bibs) · [Zewnętrzni providerzy BookOrbit](https://github.com/bookorbit/bookorbit/blob/v3.13.0/docs/METADATA_PROVIDERS.md)

Provider obsługuje druk, e-booki, audiobooki i komiksy oznaczone deskryptorem `Komiks` lub `Komiks historyczny`. Zwraca dostępne dane bibliograficzne, w tym tytuł, autorów, wydawcę, rok, ISBN, język, jednoznaczną liczbę stron, gatunki i numerowane serie. Okładki i opisy można uzupełniać z innych źródeł w BookOrbit.

## Instalacja w Docker Compose i Synology

1. Umieść kopię repozytorium w podkatalogu `bookorbit-provider-bnpl` względem pliku Compose BookOrbit.
2. Dodaj poniższą usługę pod istniejącym kluczem `services`. Przy własnych sieciach przypisz provider do tej samej sieci co BookOrbit. Provider potrzebuje połączenia HTTPS z `data.bn.org.pl`.

   ```yaml
   bn-data-provider:
     build: ./bookorbit-provider-bnpl
     restart: unless-stopped
   ```

3. Na Synology zaktualizuj projekt w **Container Manager → Project → YAML Configurations**. W katalogu projektu można też uruchomić `docker compose up -d --build bn-data-provider`.
4. W BookOrbit przejdź do **Settings → Metadata → Providers → External → Add provider**. Wpisz `http://bn-data-provider:8080`, włącz **Allow private address** i zostaw co najmniej 10 s limitu czasu. Zapisz ustawienia, wybierz **Test** i włącz provider.
5. Zacznij od ręcznego wyszukiwania lub próby w Library Dock. Aby używać BN przy automatycznym uzupełnianiu, dodaj ją do wybranych **Field Rules**.

Port pozostaje w sieci Compose. Kontener działa jako użytkownik `node`, bez dostępu do plików książek ani bazy BookOrbit. `GET /healthz` sprawdza działanie procesu niezależnie od dostępności katalogu.

| Zmienna | Domyślnie | Znaczenie |
|---|---|---|
| `PORT` | `8080` | Port HTTP wewnątrz kontenera |
| `AUTH_TOKEN` | pusta | Opcjonalny token z widocznych znaków ASCII. W BookOrbit ustaw **Authorization header** na `Bearer <token>`. |

## Wyszukiwanie i prywatność

Po podaniu poprawnego ISBN provider najpierw szuka konkretnego wydania. Jeżeli nie znajduje zgodnego rekordu, a BookOrbit przekazał tytuł, szuka po tytule i dostępnym autorze. Może wtedy zwrócić inne wydanie z jego własnym ISBN. Sprawdź wydawcę i rok przed zastosowaniem wyniku do importowanej książki. Wyniki tytułowe pochodzą z ograniczonej puli kandydatów BN, więc popularne tytuły mogą mieć dalsze wydania w katalogu.

Provider przekazuje do BN tylko parametry potrzebne do danej operacji, takie jak ISBN, tytuł, autor, typ materiału lub identyfikator BN. Nie zapisuje zapytań ani nagłówków autoryzacji w logach. Wykonuje jedno zapytanie do BN naraz, z odstępem co najmniej sekundy między rozpoczęciami. Metadane źródłowe BN Data są dostępne na licencji CC0 1.0. [Warunki wykorzystania danych BN](https://data.bn.org.pl/docs/bibs)

## Rozwój i weryfikacja

Wymagany jest Node.js 24. TypeScript i typy Node służą do kompilacji i kontroli typów, a Vitest do testów jednostkowych i HTTP. Środowisko wykonawcze korzysta z wbudowanych modułów Node.

```sh
npm ci
npm run typecheck
npm test
npm run build
npm start
```

Testy Vitest działają offline, z przykładami z BN Data i symulowanym źródłem. Testy HTTP otwierają losowy port na `127.0.0.1`. Z uruchomionym providerem można wykonać próbę na żywo z katalogu `conformance` oficjalnego repozytorium providerów BookOrbit. [Checker BookOrbit](https://github.com/bookorbit/bookorbit-metadata-providers/tree/main/conformance)

```sh
go run . -url http://127.0.0.1:8080 -query Lalka
```

Obraz dla obu architektur można zapisać lokalnie jako archiwum OCI, używając buildera obsługującego `linux/amd64` i `linux/arm64`.

```sh
docker buildx build --platform linux/amd64,linux/arm64 --output type=oci,dest=/tmp/bookorbit-provider-bnpl.oci.tar .
```

## English quick start

This external BookOrbit provider looks up editions in the National Library of Poland. Build it as the `bn-data-provider` service in the BookOrbit Compose project using the snippet above. Add `http://bn-data-provider:8080` in BookOrbit, enable **Allow private address**, run **Test**, then enable the provider. Keep the port private to the Compose network. Set `AUTH_TOKEN` and the matching `Bearer <token>` authorization header if you need authentication.

When a valid ISBN has no exact match, the provider uses the title and available author. The returned metadata may describe another edition. The provider sends only the parameters needed for the search or lookup to BN Data and omits the search terms and token from its logs. Metadata from BN Data is licensed under CC0 1.0. [BN Data API and data license](https://data.bn.org.pl/docs/bibs)
