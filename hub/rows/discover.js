'use strict';

const discovery = require('../core/home-discovery');

module.exports = {
  id: 'discover',
  title: 'Discover something new',
  card: 'poster',
  order: 27,
  scope: 'adult',
  max: 30,
  build: discovery.recommendations,
};
