// The OAuth2 redirect shell: Swagger's authorize flow opens this page and
// posts the code back to the opener. Static markup; the
// script is static/js/pages/swagger-oauth2-redirect.js.
export const OAUTH2_REDIRECT_HTML = `
    <!doctype html>
    <html lang="en-US">
    <head>
        <title>Swagger UI: OAuth2 Redirect</title>
    </head>
    <body>
    <script src="/static/js/pages/swagger-oauth2-redirect.js"></script>
    </body>
    </html>
        `;
