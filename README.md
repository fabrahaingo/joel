[![TypeScript](https://badges.frapsoft.com/typescript/code/typescript.svg?v=101)](https://github.com/microsoft/TypeScript)
[![Lint](https://github.com/fabrahaingo/joel/actions/workflows/lint.yml/badge.svg?branch=main)](https://github.com/fabrahaingo/joel/actions/workflows/lint.yml)
[![Tests](https://github.com/fabrahaingo/joel/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/fabrahaingo/joel/actions/workflows/tests.yml)
[![Coverage](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/fabrahaingo/joel/badges/coverage.json)](https://github.com/fabrahaingo/joel/actions/workflows/coverage.yml)
[![code style: prettier](https://img.shields.io/badge/code_style-prettier-ff69b4.svg?style=flat-square)](https://github.com/prettier/prettier)
<br />
[![NodeJS](https://img.shields.io/badge/node.js-6DA55F?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![MongoDB](https://img.shields.io/badge/MongoDB-%234ea94b.svg?style=for-the-badge&logo=mongodb&logoColor=white)](https://www.mongodb.com/)
<br />
[![GitHub contributors](https://img.shields.io/github/contributors-anon/fabrahaingo/joel)](https://github.com/fabrahaingo/joel/graphs/contributors)
[![GitHub last commit](https://img.shields.io/github/last-commit/fabrahaingo/joel)](https://github.com/fabrahaingo/joel/commits/main/)
<br />
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

<!-- PROJECT LOGO -->
<br />
<p align="center">
  <a href="./img/logo.png">
    <img src="img/logo.png" alt="Logo" width="1142" height="1099">
  </a>
  <h3 align="center">Restez informé·e des nominations au JO de votre réseau, où que vous chattiez 💬</h3>
  <p align="center">
    <a href="https://www.joel-officiel.fr/"><strong>Découvrir JOEL et recevoir des alertes du Journal officiel</strong></a>
    <br />
    <a href="https://www.joel-officiel.fr/guide-utilisation.html">Guide d'utilisation</a>
    ·
    <a href="https://www.joel-officiel.fr/exemples-utilisation.html">Exemples</a>
  </p>
</p>

<!-- TABLE OF CONTENTS -->
<details open="open">
  <summary>Table des matières</summary>
  <ol>
    <li>
      <a href="#about-the-project">A propos de ce projet</a>
      <ul>
        <li><a href="#built-with">Built With</a></li>
      </ul>
    </li>
    <li>
      <a href="#getting-started">Démarrer</a>
      <ul>
        <li><a href="#prérequis">Prérequis</a></li>
        <li><a href="#installation">Installation</a></li>
      	<li><a href="#utilisation">Utilisation</a></li>
	  </ul>
    </li>
    <li><a href="#contribuer">Contribuer</a></li>
	<li><a href="#bug"> Bug </a></li>
	<li><a href="#confidentialité"> Confidentialité </a></li>
    <li><a href="#contact">Contact</a></li>
    <!-- <li><a href="#acknowledgements">Acknowledgements</a></li> -->
  </ol>
</details>

## A propos de ce projet

On en avait marre de passer à côté de certaines nominations au Journal officiel de nos amis, collègues et organisations favorites.
</br></br>

Du coup, on a développé JOEL, un compagnon de veille qui nous chuchote les nominations importantes directement là où nous discutons déjà 👇
</br></br>

En effet, à l’heure actuelle, la version électronique du JO ne permet pas de faire une veille personnalisée des nominations. 🤷‍♂️
</br></br>
On a donc commencé par un bot Télégram pour être tenus au courant quotidiennement des mentions au JO des personnes qu’on voulait suivre.
</br>

JOEL parle désormais couramment **Tchap**, **WhatsApp**, **Signal**, **Telegram** et **Matrix**, et son accent s’adapte à toute autre messagerie grâce à une interface d’intégration unique. Si votre équipe traîne ailleurs (Mattermost, IRC, tam-tam codé…), il suffit de brancher un nouveau connecteur et JOEL débarque !
</br>

JOEL c’est aussi:

<li> ⌨️ Une solution 100% open source</li>
<li> 💸 Un outil d’intérêt général sans but lucratif </li>
<li>🛡 Vos données ne sont ni vendues, ni utilisées pour de la publicité </li>
<li>🧩 Un nouvel élément de transparence et d’accessibilité du JO, dans la logique initiée par l’outil Jorfsearch de <a href="https://github.com/nathanncohen">Nathann Cohen</a> sur lequel est construit JOEL </li>
</br> 🤔 Et pourquoi « JOEL »? 
En hommage au <a href="https://fr.wikipedia.org/wiki/Fichier:Publicit%C3%A9_3615_JOEL.png">3615 JOEL</a>, qui permettait de consulter le <b>J</b>ournal <b>O</b>fficiel <b>EL</b>ectronique sur Minitel 😉 </br>

## Built With

JOEL se base sur l'outil l'outil <a href="https://jorfsearch.steinertriples.ch/">JORFSearch</a> développé par <a href="https://github.com/nathanncohen">Nathann Cohen</a> et permettant de faire de chercher les nominations au JO.

## Démarrer

### Prérequis

JOEL requiert d'avoir téléchargé au moins une des applications compatibles (Tchap, WhatsApp, Signal, Telegram, Matrix… ou la messagerie que vous brancherez vous-même 😎).

### Installation

Depuis le [site](https://www.joel-officiel.fr/), vous pouvez ouvrir JOEL dans Tchap, WhatsApp, Signal, Telegram ou Matrix. Le [guide d'utilisation](https://www.joel-officiel.fr/guide-utilisation.html) explique les premiers pas.

- Tchap : <a href="https://links.joel-officiel.fr/tchap">Pour les agents publics !</a>
- Signal : <a href="https://links.joel-officiel.fr/signal">C'est ici !</a>
- Telegram : <a href="https://t.me/JOEL_hellofabot">Par ici !</a>
- WhatsApp : <a href="https://wa.me/33769441915?text=Bonjour%20JOEL%20!">Par là !</a>
- Matrix : <a href="https://matrix.to/#/@joel_bot:matrix.org">Ici encore !</a>

### Utilisation

#### Rechercher une personne

Touchez « 👨‍💼 Nominations », puis envoyez le prénom et le nom de la personne. JOEL affiche les dernières mentions de cette personne au JO.

Vous avez repéré une personne à ne pas lâcher des yeux ? Touchez « 🔎 Suivre » sous le résultat. Vous pouvez aussi :

- 🎓 Importer toute une promotion ENA/INSP en un clin d'œil
- 📰 Envoyer la référence d'un texte du JO (par exemple JORFTEXT000052060473) pour suivre les personnes qui y sont citées

#### Suivre des organisations et des fonctions

Les nominations ne concernent pas que des personnes :

- 🏢 Ajoutez des organisations entières pour être alerté quand elles bougent: Conseil d'Etat, Commission parlementaires, ANR ...
- 🪑 Suivez des intitulés de postes ou de fonctions pour traquer les nouveaux arrivants: Ambassadeurs, (sous-)-Préfets, Juges ...

## Fonctionnalités clés

- 🔔 Notifications quotidiennes ou à la demande selon votre canal favori (pour prouver à votre hiérarchie que vous étiez au courant avant tout le monde)
- 🗂 Gestion multi-listes pour séparer vos veilles (par équipe, par sujet, par curiosité malsaine)
- 🛠 Interface d’intégration pour brancher rapidement une nouvelle messagerie ou un workflow interne

## Bug

En cas de bug, écrivez à contact@joel-officiel.fr en mentionnant votre identifiant personnel (obtenu en touchant « ❓ Aide & Stats »).

## Confidentialité

Pour vous envoyer vos alertes, JOEL enregistre vos suivis et votre identifiant de messagerie. Sur WhatsApp, cet identifiant est votre numéro de téléphone. Vos données ne sont ni vendues, ni utilisées pour de la publicité. 🛡

Le détail se trouve dans la [politique de confidentialité](https://www.joel-officiel.fr/politique-confidentialite.html).

## Contribuer

Toute contribution sera **grandement appréciée** 🤗

1. Forker le projet
2. Créer une branche feature ('git checkout -b feature/AmazingFeature')
3. Commiter les changement ('git commit -m 'Add some AmazingFeature')
4. Pusher dans la branche ('git push origin feature/AmazingFeature')
5. Ouvrir un Pull Request

## Contact

<a href="https://www.linkedin.com/in/fabien-rahaingomanana/">Fabien RAHAINGOMANANA</a>

<a href="https://www.linkedin.com/in/philemon-perrot/">Philémon PERROT</a>

<a href="https://dany.mestas.dev/">Dany MESTAS</a>

## License

Ce projet est sous licence MIT.
